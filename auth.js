// ============================================================================
// 10_auth_service.js — Registration + email verification API
//
// FLOW:
//   1. POST /api/auth/register  -> creates an (unconfirmed) Supabase Auth
//      user + profile row, generates a 6-digit code, emails it.
//   2. POST /api/auth/verify    -> checks the code, marks the user verified
//      and confirms their email in Supabase Auth so they can sign in.
//   3. POST /api/auth/resend    -> issues a new code (rate-limited).
//
// The `profiles` table already has `handle_new_user` trigger (01_schema.sql)
// that auto-creates a profile row on auth.users insert, and `is_verified`
// defaults to false — this module drives that flag to true.
// ============================================================================

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');
const { sendVerificationEmail } = require('../services/email');

const router = express.Router();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const CODE_LENGTH = 6;
const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const CODE_HASH_ROUNDS = 10;

// Stricter limits than the general API limiter — these routes are prime
// targets for abuse (account enumeration, code brute-forcing, email spam).
const registerLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });
const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
const resendLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5 });

// ---------------------------------------------------------------------------
// POST /api/auth/register
// body: { email, password, name }
// ---------------------------------------------------------------------------
router.post('/auth/register', registerLimiter, async (req, res) => {
  const { email, password, name } = req.body || {};

  const validationError = validateRegistration({ email, password, name });
  if (validationError) return res.status(400).json({ error: validationError });

  const normalizedEmail = email.trim().toLowerCase();

  try {
    // Create the auth user unconfirmed — Supabase won't allow sign-in via
    // signInWithPassword until email_confirm is flipped to true, which we
    // do ourselves in /verify once the code checks out.
    const { data: created, error: createError } = await supabase.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: false,
      user_metadata: { display_name: name.trim() },
    });

    if (createError) {
      // Supabase returns a distinct error for duplicate emails.
      if (createError.status === 422 || /already registered/i.test(createError.message)) {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }
      throw createError;
    }

    const userId = created.user.id;

    await issueAndSendCode({ userId, email: normalizedEmail, name: name.trim() });

    res.status(201).json({
      message: 'Account created. Check your email for a verification code.',
      userId,
      email: normalizedEmail,
    });
  } catch (err) {
    console.error('register error:', err);
    res.status(500).json({ error: 'Failed to create account' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/auth/verify
// body: { email, code }
// ---------------------------------------------------------------------------
router.post('/auth/verify', verifyLimiter, async (req, res) => {
  const { email, code } = req.body || {};

  if (!email || !code) {
    return res.status(400).json({ error: 'Email and code are required' });
  }
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Code must be 6 digits' });
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const userId = await getUserIdByEmail(normalizedEmail);
    if (!userId) return res.status(404).json({ error: 'No account found for this email' });

    const { data: record, error: recordErr } = await supabase
      .from('email_verifications')
      .select('*')
      .eq('user_id', userId)
      .is('consumed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (recordErr) throw recordErr;
    if (!record) {
      return res.status(400).json({ error: 'No pending verification. Please request a new code.' });
    }
    if (new Date(record.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Code expired. Please request a new one.' });
    }
    if (record.attempts >= record.max_attempts) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Please request a new code.' });
    }

    const matches = await bcrypt.compare(code, record.code_hash);

    if (!matches) {
      await supabase
        .from('email_verifications')
        .update({ attempts: record.attempts + 1 })
        .eq('id', record.id);

      const remaining = record.max_attempts - (record.attempts + 1);
      return res.status(400).json({
        error: 'Incorrect code',
        attemptsRemaining: Math.max(remaining, 0),
      });
    }

    // Success: consume the code, confirm the email in Supabase Auth, mark
    // the profile verified.
    await Promise.all([
      supabase
        .from('email_verifications')
        .update({ consumed_at: new Date().toISOString() })
        .eq('id', record.id),
      supabase.auth.admin.updateUserById(userId, { email_confirm: true }),
      supabase.from('profiles').update({ is_verified: true }).eq('id', userId),
    ]);

    res.json({ message: 'Email verified. You can now sign in.', userId });
  } catch (err) {
    console.error('verify error:', err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/auth/resend
// body: { email }
// ---------------------------------------------------------------------------
router.post('/auth/resend', resendLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Email is required' });

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const userId = await getUserIdByEmail(normalizedEmail);
    // Deliberately vague response either way — don't reveal whether an
    // email is registered (avoids account enumeration via this endpoint).
    if (!userId) {
      return res.json({ message: 'If that account exists, a new code has been sent.' });
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('is_verified, display_name')
      .eq('id', userId)
      .single();

    if (profile?.is_verified) {
      return res.json({ message: 'This account is already verified. Please sign in.' });
    }

    // Cheap cooldown: block resend if the last code was issued < 60s ago.
    const { data: last } = await supabase
      .from('email_verifications')
      .select('created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (last && Date.now() - new Date(last.created_at).getTime() < 60_000) {
      return res.status(429).json({ error: 'Please wait a moment before requesting another code.' });
    }

    await issueAndSendCode({ userId, email: normalizedEmail, name: profile?.display_name });

    res.json({ message: 'If that account exists, a new code has been sent.' });
  } catch (err) {
    console.error('resend error:', err);
    res.status(500).json({ error: 'Failed to resend code' });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function issueAndSendCode({ userId, email, name }) {
  const code = crypto.randomInt(0, 10 ** CODE_LENGTH).toString().padStart(CODE_LENGTH, '0');
  const codeHash = await bcrypt.hash(code, CODE_HASH_ROUNDS);
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000).toISOString();

  // Invalidate any prior unconsumed codes for this user so only the latest
  // one is valid (prevents an old, possibly-leaked code from still working).
  await supabase
    .from('email_verifications')
    .update({ consumed_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('consumed_at', null);

  const { error } = await supabase.from('email_verifications').insert({
    user_id: userId,
    email,
    code_hash: codeHash,
    expires_at: expiresAt,
    max_attempts: MAX_ATTEMPTS,
  });
  if (error) throw error;

  await sendVerificationEmail({ to: email, name, code });
}

async function getUserIdByEmail(email) {
  // Requires the `get_user_id_by_email` SQL function defined in
  // 09_auth_schema.sql. Using an RPC to a SECURITY DEFINER function (rather
  // than admin.listUsers, which has no server-side email filter and doesn't
  // scale past a small user base) keeps this a single indexed lookup
  // regardless of user count.
  const { data, error } = await supabase.rpc('get_user_id_by_email', { lookup_email: email });
  if (error) throw error;
  return data || null;
}

function validateRegistration({ email, password, name }) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'A valid email is required';
  if (!password || password.length < 8) return 'Password must be at least 8 characters';
  if (!name || !name.trim()) return 'Name is required';
  if (name.trim().length > 40) return 'Name must be 40 characters or fewer';
  return null;
}

module.exports = router;

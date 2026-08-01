// ============================================================================
// routes/safety.js — Photo moderation gate, reports, blocks, and the admin
// report-review queue. Fills the three "still stubbed" gaps from the README.
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { moderateImage } = require('../services/moderation');

const router = express.Router();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ---------------------------------------------------------------------------
// Auth middleware (same pattern as chat.js): verifies the Supabase JWT and
// attaches req.userId.
// ---------------------------------------------------------------------------
async function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Missing auth token' });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: 'Invalid or expired token' });

  req.userId = data.user.id;
  next();
}

// Admin gate: reuses requireAuth, then checks profiles.is_admin.
async function requireAdmin(req, res, next) {
  const { data, error } = await supabase
    .from('profiles')
    .select('is_admin')
    .eq('id', req.userId)
    .single();

  if (error || !data?.is_admin) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

router.use(requireAuth);

// ---------------------------------------------------------------------------
// POST /api/photos/verify
// body: { imageUrl }
// Called right after a Supabase Storage upload completes, before the client
// PATCHes profiles.photos. Rejects hard violations outright; flagged photos
// are allowed through but recorded for review.
// ---------------------------------------------------------------------------
router.post('/photos/verify', async (req, res) => {
  const { imageUrl } = req.body || {};
  if (!imageUrl) return res.status(400).json({ error: 'imageUrl is required' });

  try {
    const moderation = await moderateImage(imageUrl);

    if (moderation.verdict === 'reject') {
      return res.status(422).json({
        approved: false,
        error: 'This photo was rejected by content moderation.',
        category: moderation.topCategory,
      });
    }

    if (moderation.verdict === 'flag') {
      // Allowed through, but logged as a report against the uploader so it
      // shows up in the admin queue for a human look.
      await supabase.from('reports').insert({
        reporter_id: req.userId,
        reported_id: req.userId,
        reason: 'other',
        details: `Auto-flagged photo upload (category: ${moderation.topCategory})`,
      });
    }

    res.json({ approved: true, flagged: moderation.verdict === 'flag' });
  } catch (err) {
    console.error('photo verify error:', err);
    res.status(500).json({ error: 'Could not verify photo. Please try again.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/reports
// body: { reportedId, reason, details?, messageId? }
// ---------------------------------------------------------------------------
const VALID_REASONS = ['inappropriate_photo', 'harassment', 'fake_profile', 'spam', 'underage', 'other'];

router.post('/reports', async (req, res) => {
  const { reportedId, reason, details, messageId } = req.body || {};

  if (!reportedId) return res.status(400).json({ error: 'reportedId is required' });
  if (!VALID_REASONS.includes(reason)) {
    return res.status(400).json({ error: `reason must be one of: ${VALID_REASONS.join(', ')}` });
  }
  if (reportedId === req.userId) {
    return res.status(400).json({ error: "You can't report yourself" });
  }

  const { data, error } = await supabase
    .from('reports')
    .insert({
      reporter_id: req.userId,
      reported_id: reportedId,
      reason,
      details: details || null,
      message_id: messageId || null,
    })
    .select('id')
    .single();

  if (error) return res.status(500).json({ error: 'Failed to submit report' });
  res.status(201).json({ message: 'Report submitted. Our team will review it.', reportId: data.id });
});

// ---------------------------------------------------------------------------
// POST /api/blocks
// body: { blockedId }
// ---------------------------------------------------------------------------
router.post('/blocks', async (req, res) => {
  const { blockedId } = req.body || {};
  if (!blockedId) return res.status(400).json({ error: 'blockedId is required' });
  if (blockedId === req.userId) return res.status(400).json({ error: "You can't block yourself" });

  const { error } = await supabase
    .from('blocks')
    .upsert({ blocker_id: req.userId, blocked_id: blockedId }, { onConflict: 'blocker_id,blocked_id' });

  if (error) return res.status(500).json({ error: 'Failed to block profile' });
  res.status(201).json({ message: 'Profile blocked' });
});

// ---------------------------------------------------------------------------
// DELETE /api/blocks/:blockedId — unblock
// ---------------------------------------------------------------------------
router.delete('/blocks/:blockedId', async (req, res) => {
  const { error } = await supabase
    .from('blocks')
    .delete()
    .eq('blocker_id', req.userId)
    .eq('blocked_id', req.params.blockedId);

  if (error) return res.status(500).json({ error: 'Failed to unblock profile' });
  res.json({ message: 'Profile unblocked' });
});

// ---------------------------------------------------------------------------
// Admin report-review queue
// ---------------------------------------------------------------------------

// GET /api/admin/reports?status=pending
router.get('/admin/reports', requireAdmin, async (req, res) => {
  const status = req.query.status || 'pending';

  const { data, error } = await supabase
    .from('reports')
    .select(`
      id, reason, details, status, created_at, message_id,
      reporter:reporter_id ( id, display_name ),
      reported:reported_id ( id, display_name, photos, is_active )
    `)
    .eq('status', status)
    .order('created_at', { ascending: true })
    .limit(100);

  if (error) return res.status(500).json({ error: 'Failed to load reports' });
  res.json({ reports: data });
});

// PATCH /api/admin/reports/:id
// body: { status: 'reviewing'|'actioned'|'dismissed', deactivateReportedUser?: boolean }
router.patch('/admin/reports/:id', requireAdmin, async (req, res) => {
  const { status, deactivateReportedUser } = req.body || {};
  const validStatuses = ['pending', 'reviewing', 'actioned', 'dismissed'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${validStatuses.join(', ')}` });
  }

  const { data: report, error: fetchErr } = await supabase
    .from('reports')
    .select('reported_id')
    .eq('id', req.params.id)
    .single();
  if (fetchErr || !report) return res.status(404).json({ error: 'Report not found' });

  const { error } = await supabase
    .from('reports')
    .update({ status, reviewed_by: req.userId, reviewed_at: new Date().toISOString() })
    .eq('id', req.params.id);
  if (error) return res.status(500).json({ error: 'Failed to update report' });

  if (status === 'actioned' && deactivateReportedUser) {
    await supabase.from('profiles').update({ is_active: false }).eq('id', report.reported_id);
  }

  res.json({ message: 'Report updated' });
});

module.exports = router;

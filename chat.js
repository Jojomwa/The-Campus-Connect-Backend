// ============================================================================
// 05_chat_service.js — Chat backend
//
// ARCHITECTURE DECISION: Supabase Realtime (not a dedicated WebSocket
// service) for distribution, fronted by this REST API for writes.
//
// Why Realtime over a standalone WebSocket server for this stage:
//   - You're already on Supabase for auth/DB/storage — Realtime listens to
//     Postgres logical replication, so "new message" delivery is free once
//     the row is inserted. No separate connection-state service to run,
//     scale, or keep in sync with the DB.
//   - RLS applies to Realtime subscriptions too, so the same policies that
//     protect REST/DB reads also gate the websocket feed — one security
//     model instead of two.
//   - Supabase's free/pro tiers handle a few hundred concurrent connections
//     comfortably, which covers MVP-through-early-growth.
//
// Why you WRITE through this API instead of letting the client insert
// directly into `messages` via the Supabase client:
//   - It lets us moderate every message BEFORE it's persisted/broadcast,
//     which a client-side-only insert can't guarantee (a modified client
//     could skip it). The RLS insert policy from the schema still applies
//     as defense-in-depth, but the moderation gate has to live server-side.
//
// When to graduate to a dedicated WebSocket service (e.g. a small
// Socket.IO/uWebSockets cluster, or Supabase's paid "Realtime Broadcast" at
// higher tiers): once you need >~500 concurrent chat connections, typing
// indicators / presence at scale, or delivery outside what Postgres CDC
// can comfortably push. Nothing here locks you in — clients would just
// subscribe to a different channel instead of `postgres_changes`.
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { moderateText } = require('../services/moderation');

const router = express.Router();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ---------------------------------------------------------------------------
// Auth middleware: verifies the Supabase JWT sent by the RN client and
// attaches req.userId. All chat routes require this.
// ---------------------------------------------------------------------------
async function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Missing auth token' });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: 'Invalid or expired token' });

  req.userId = data.user.id;
  next();
}

router.use(requireAuth);

// ---------------------------------------------------------------------------
// GET /api/matches/:matchId/messages — paginated history
// ---------------------------------------------------------------------------
router.get('/matches/:matchId/messages', async (req, res) => {
  const { matchId } = req.params;
  const before = req.query.before; // ISO timestamp cursor, optional
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);

  const authErr = await assertParticipant(req.userId, matchId, res);
  if (authErr) return;

  let query = supabase
    .from('messages')
    .select('id, sender_id, content, created_at, read_at, is_flagged')
    .eq('match_id', matchId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (before) query = query.lt('created_at', before);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: 'Failed to load messages' });

  res.json({ messages: data.reverse() });
});

// ---------------------------------------------------------------------------
// POST /api/matches/:matchId/messages — send a message (moderation gate here)
// ---------------------------------------------------------------------------
router.post('/matches/:matchId/messages', async (req, res) => {
  const { matchId } = req.params;
  const { content } = req.body;

  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Message content is required' });
  }
  if (content.length > 2000) {
    return res.status(400).json({ error: 'Message too long (2000 char max)' });
  }

  const authErr = await assertParticipant(req.userId, matchId, res);
  if (authErr) return;

  // --- Moderation gate ---
  const moderation = await moderateText(content);

  if (moderation.verdict === 'reject') {
    return res.status(422).json({
      error: 'Message blocked by content moderation',
      category: moderation.topCategory,
    });
  }

  const { data, error } = await supabase
    .from('messages')
    .insert({
      match_id: matchId,
      sender_id: req.userId,
      content,
      is_flagged: moderation.verdict === 'flag',
    })
    .select('id, sender_id, content, created_at, is_flagged')
    .single();

  if (error) return res.status(500).json({ error: 'Failed to send message' });

  // Supabase Realtime picks up this INSERT automatically and pushes it to
  // both participants' subscribed clients — no manual broadcast needed.
  res.status(201).json({ message: data });
});

// ---------------------------------------------------------------------------
// PATCH /api/matches/:matchId/read — mark messages as read
// ---------------------------------------------------------------------------
router.patch('/matches/:matchId/read', async (req, res) => {
  const { matchId } = req.params;

  const authErr = await assertParticipant(req.userId, matchId, res);
  if (authErr) return;

  const { error } = await supabase
    .from('messages')
    .update({ read_at: new Date().toISOString() })
    .eq('match_id', matchId)
    .neq('sender_id', req.userId)
    .is('read_at', null);

  if (error) return res.status(500).json({ error: 'Failed to mark as read' });
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Helper: confirms req.userId is a participant of an active match.
// Sends the response itself on failure and returns a truthy value so
// callers can `if (authErr) return;`.
// ---------------------------------------------------------------------------
async function assertParticipant(userId, matchId, res) {
  const { data, error } = await supabase
    .from('matches')
    .select('user_a, user_b, is_active')
    .eq('id', matchId)
    .single();

  if (error || !data) {
    res.status(404).json({ error: 'Match not found' });
    return true;
  }
  if (!data.is_active) {
    res.status(410).json({ error: 'This match is no longer active' });
    return true;
  }
  if (userId !== data.user_a && userId !== data.user_b) {
    res.status(403).json({ error: 'Not a participant in this match' });
    return true;
  }
  return false;
}

module.exports = router;

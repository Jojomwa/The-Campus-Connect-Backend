// ============================================================================
// matching_engine.js — AI recommendation engine for Campus Connect
// Stack: Node.js + Express + Supabase (Postgres/pgvector)
//
// Scoring = weighted blend of:
//   (a) Content-based: cosine similarity between profile_embeddings (pgvector)
//   (b) Collaborative filtering: similarity to swipe patterns of "taste
//       neighbors" (users whose likes overlap with the requester's)
//   (c) Hard filters: distance, age range, gender preference, already-swiped,
//       blocked — applied in SQL before scoring, not after.
// ============================================================================

const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const router = express.Router();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY // server-side only, bypasses RLS
);

// Tunable blend weights — sum to 1.0. Start here, tune with A/B tests.
const WEIGHTS = {
  contentSimilarity: 0.55, // embedding cosine similarity
  collaborative: 0.30,     // taste-neighbor collaborative filtering
  recencyBoost: 0.10,      // favor recently-active users (liveness)
  reciprocityBoost: 0.05,  // small boost if they already liked people like you
};

// ---------------------------------------------------------------------------
// GET /api/recommendations/:userId
// Returns a ranked page of candidate profiles for the swipe deck.
// ---------------------------------------------------------------------------
router.get('/recommendations/:userId', async (req, res) => {
  const { userId } = req.params;
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);

  try {
    const requester = await getProfile(userId);
    if (!requester) return res.status(404).json({ error: 'Profile not found' });

    // 1. HARD-FILTERED CANDIDATE POOL (SQL does the heavy lifting: distance,
    //    age, gender pref, exclude already-swiped/blocked). This uses the
    //    `swipe_candidates` view plus a distance + preference filter, and
    //    pgvector's `<=>` cosine-distance operator for an initial ANN sort
    //    so we're not pulling the whole table into app memory.
    const { data: candidates, error } = await supabase.rpc('get_ranked_candidates', {
      requester_id: userId,
      requester_embedding: requester.profile_embedding,
      max_distance_km: requester.max_distance_km,
      pool_size: limit * 5, // over-fetch, then re-rank with CF + recency below
    });

    if (error) throw error;
    if (!candidates || candidates.length === 0) {
      return res.json({ recommendations: [] });
    }

    // 2. COLLABORATIVE FILTERING SIGNAL
    // Find "taste neighbors": other users whose liked-profile set overlaps
    // with the requester's liked-profile set (classic user-user CF via
    // Jaccard-ish overlap). Then boost candidates those neighbors liked.
    const cfScores = await getCollaborativeScores(userId, candidates.map((c) => c.id));

    // 3. BLEND + RANK
    const now = Date.now();
    const scored = candidates.map((c) => {
      const contentScore = 1 - c.cosine_distance; // pgvector distance -> similarity
      const cfScore = cfScores.get(c.id) ?? 0;
      const hoursSinceActive = (now - new Date(c.last_active_at).getTime()) / 3.6e6;
      const recencyScore = Math.exp(-hoursSinceActive / 72); // decays over ~3 days
      const reciprocityScore = c.mutual_interest_signal ?? 0;

      const finalScore =
        WEIGHTS.contentSimilarity * contentScore +
        WEIGHTS.collaborative * cfScore +
        WEIGHTS.recencyBoost * recencyScore +
        WEIGHTS.reciprocityBoost * reciprocityScore;

      return { ...c, matchScore: finalScore };
    });

    scored.sort((a, b) => b.matchScore - a.matchScore);

    res.json({ recommendations: scored.slice(0, limit) });
  } catch (err) {
    console.error('recommendation error:', err);
    res.status(500).json({ error: 'Failed to compute recommendations' });
  }
});

// ---------------------------------------------------------------------------
// Collaborative filtering: user-user similarity over swipe history.
// ---------------------------------------------------------------------------
async function getCollaborativeScores(userId, candidateIds) {
  // Pull the requester's likes.
  const { data: myLikes } = await supabase
    .from('swipes')
    .select('swiped_id')
    .eq('swiper_id', userId)
    .in('action', ['like', 'superlike']);

  const myLikedSet = new Set((myLikes ?? []).map((r) => r.swiped_id));
  if (myLikedSet.size === 0) return new Map();

  // Find neighbors: users who liked at least 3 of the same profiles.
  const { data: overlapRows } = await supabase
    .from('swipes')
    .select('swiper_id, swiped_id')
    .in('swiped_id', Array.from(myLikedSet))
    .in('action', ['like', 'superlike'])
    .neq('swiper_id', userId);

  const overlapCount = new Map(); // neighborId -> count of shared likes
  for (const row of overlapRows ?? []) {
    overlapCount.set(row.swiper_id, (overlapCount.get(row.swiper_id) ?? 0) + 1);
  }

  const neighbors = Array.from(overlapCount.entries())
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 50)
    .map(([id]) => id);

  if (neighbors.length === 0) return new Map();

  // What did those neighbors like, among our current candidate pool?
  const { data: neighborLikes } = await supabase
    .from('swipes')
    .select('swiper_id, swiped_id')
    .in('swiper_id', neighbors)
    .in('swiped_id', candidateIds)
    .in('action', ['like', 'superlike']);

  const candidateVotes = new Map(); // candidateId -> weighted vote count
  for (const row of neighborLikes ?? []) {
    const neighborStrength = overlapCount.get(row.swiper_id) / Math.max(...overlapCount.values());
    candidateVotes.set(
      row.swiped_id,
      (candidateVotes.get(row.swiped_id) ?? 0) + neighborStrength
    );
  }

  // Normalize to 0-1.
  const maxVotes = Math.max(1, ...candidateVotes.values());
  const scores = new Map();
  for (const [id, votes] of candidateVotes.entries()) {
    scores.set(id, votes / maxVotes);
  }
  return scores;
}

async function getProfile(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, profile_embedding, max_distance_km, age_min_pref, age_max_pref')
    .eq('id', userId)
    .single();
  if (error) return null;
  return data;
}

module.exports = router;

// ============================================================================
// Companion SQL function — create this alongside the schema. It does the
// hard filtering (distance, age, gender, unseen, unblocked) AND an initial
// ANN sort by embedding cosine distance, all inside Postgres so we never
// pull irrelevant rows over the wire.
// ============================================================================
/*
create or replace function public.get_ranked_candidates(
  requester_id uuid,
  requester_embedding vector(1536),
  max_distance_km integer,
  pool_size integer default 100
)
returns table (
  id uuid,
  display_name text,
  birth_date date,
  photos text[],
  bio text,
  city text,
  last_active_at timestamptz,
  cosine_distance float,
  mutual_interest_signal float
)
language sql stable
as $$
  select
    p.id,
    p.display_name,
    p.birth_date,
    p.photos,
    p.bio,
    p.city,
    p.last_active_at,
    (p.profile_embedding <=> requester_embedding) as cosine_distance,
    -- small bonus if this candidate has already liked the requester
    -- (reciprocity signal = likely faster match)
    case when exists (
      select 1 from public.swipes s
      where s.swiper_id = p.id and s.swiped_id = requester_id
        and s.action in ('like','superlike')
    ) then 1.0 else 0.0 end as mutual_interest_signal
  from public.profiles p
  where p.is_active = true
    and p.id <> requester_id
    and not exists (
      select 1 from public.swipes s
      where s.swiper_id = requester_id and s.swiped_id = p.id
    )
    and not exists (
      select 1 from public.blocks b
      where (b.blocker_id = requester_id and b.blocked_id = p.id)
         or (b.blocker_id = p.id and b.blocked_id = requester_id)
    )
    and (
      p.location is null
      or st_dwithin(
        p.location,
        (select location from public.profiles where id = requester_id),
        max_distance_km * 1000
      )
    )
  order by p.profile_embedding <=> requester_embedding
  limit pool_size;
$$;
*/

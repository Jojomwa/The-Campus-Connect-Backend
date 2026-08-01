// ============================================================================
// 06_moderation_service.js — Automated content moderation
//
// RECOMMENDATION: OpenAI's Moderation API (`omni-moderation-latest`).
// Why this one over alternatives:
//   - Single API handles BOTH text and images (bios, chat messages, AND
//     profile photos) — one vendor, one integration, one bill.
//   - Free to use (no per-call cost as of this writing) — meaningful at
//     dating-app scale where every message and every photo gets scanned.
//   - Purpose-built categories relevant here: sexual content (incl.
//     sexual/minors — critical for a dating app), harassment, hate,
//     self-harm, violence — with severity scores, not just booleans, so you
//     can set different thresholds for "auto-reject" vs "flag for review."
//   - Low latency (~100-300ms), fine to call synchronously before insert.
//
// Alternatives worth knowing about, if requirements grow:
//   - AWS Rekognition (DetectModerationLabels) / Google Cloud Vision SafeSearch
//     — stronger if you need fine-grained image categories (weapons, gore,
//     specific nudity levels) or you're already on AWS/GCP infra.
//   - Hive Moderation / Sightengine — dating-app-specific vendors with extras
//     like face-match/duplicate-photo detection and age-estimation, useful
//     once you're past MVP and fighting catfishing/fake profiles at scale.
// Start with OpenAI moderation for MVP; swap in a specialized vendor later
// if false-positive/negative rates on photos become a problem — the
// `moderateImage`/`moderateText` function signatures below are the seam.
// ============================================================================

const OpenAI = require('openai');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Category score thresholds. Anything >= REJECT is blocked outright.
// Anything >= FLAG (but below REJECT) is allowed through but marked for
// human/async review — avoids false-positive lockouts on borderline cases.
const THRESHOLDS = {
  reject: 0.75,
  flag: 0.4,
};

/**
 * Moderate a plain-text string (chat message or bio).
 * @returns {Promise<{ verdict: 'allow'|'flag'|'reject', categories: object, raw: object }>}
 */
async function moderateText(text) {
  if (!text || !text.trim()) return { verdict: 'allow', categories: {}, raw: null };

  const result = await openai.moderations.create({
    model: 'omni-moderation-latest',
    input: text,
  });

  return classify(result.results[0]);
}

/**
 * Moderate an image by URL (profile photo upload).
 * @param {string} imageUrl - publicly reachable URL (e.g. Supabase Storage public URL)
 */
async function moderateImage(imageUrl) {
  const result = await openai.moderations.create({
    model: 'omni-moderation-latest',
    input: [{ type: 'image_url', image_url: { url: imageUrl } }],
  });

  return classify(result.results[0]);
}

/** Moderate text + image together in one call (e.g. a message with an attachment). */
async function moderateMixed({ text, imageUrl }) {
  const input = [];
  if (text) input.push({ type: 'text', text });
  if (imageUrl) input.push({ type: 'image_url', image_url: { url: imageUrl } });

  const result = await openai.moderations.create({
    model: 'omni-moderation-latest',
    input,
  });

  return classify(result.results[0]);
}

function classify(moderationResult) {
  if (!moderationResult) return { verdict: 'allow', categories: {}, raw: null };

  const scores = moderationResult.category_scores || {};
  const maxCategory = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  const topScore = maxCategory ? maxCategory[1] : 0;

  // Sexual content involving minors, and self-harm/instructions categories,
  // are treated as always-reject regardless of score — zero tolerance.
  const hardBlockCategories = ['sexual/minors', 'self-harm/instructions'];
  const hasHardBlock = hardBlockCategories.some((cat) => scores[cat] > 0.05);

  let verdict = 'allow';
  if (hasHardBlock || topScore >= THRESHOLDS.reject) verdict = 'reject';
  else if (topScore >= THRESHOLDS.flag) verdict = 'flag';

  return {
    verdict,
    categories: scores,
    topCategory: maxCategory ? maxCategory[0] : null,
    raw: moderationResult,
  };
}

module.exports = { moderateText, moderateImage, moderateMixed };

// ----------------------------------------------------------------------------
// Where this gets called from:
//
// 1. Chat messages — synchronously, before insert. See 05_chat_service.js:
//    a 'reject' verdict blocks the send; a 'flag' verdict inserts the
//    message but sets messages.is_flagged = true for the moderation queue.
//
// 2. Profile photos — call `moderateImage` right after a Supabase Storage
//    upload completes, before writing the URL into profiles.photos. Wire
//    this as a Supabase Storage "on upload" trigger -> Edge Function, or
//    have the client call a dedicated `POST /api/photos/verify` endpoint
//    (using this same module) before it PATCHes profiles.photos.
//
// 3. Bios — call `moderateText` in the profile-update endpoint/trigger path
//    before the bio is saved; reject synchronously so the user gets
//    immediate feedback in the profile editor.
// ----------------------------------------------------------------------------

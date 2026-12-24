const pool = require('../db');

const PROMPT_VERSION = 'v2-reusable';
const MAX_CACHE_ENTRIES = 2000;
const MAX_VARIATIONS_PER_KEY = 3;
const MAX_COMMENTARY_LENGTH = 160;

// Reject lines mentioning changing match state (overs, innings, scores) or factual contradictions.
const STATEFUL_TEXT_REGEX =
  /\b(over\s+\d+|first\s+over|second\s+over|third\s+over|innings|target|chase|winning|win\s+by|duck|\d+\s*\/\s*\d+)\b/i;
const INVENTED_DISMISSAL_REGEX = /\b(caught|bowled|lbw|stumped|run\s+out)\b/i;
const WICKET_CLAIM_REGEX = /\b(is\s+out|dismissed|wicket|depart(?:s|ed)?|gone)\b/i;

function getCacheMaxEntries() {
  const parsed = Number(process.env.AI_COMMENTARY_CACHE_MAX_ENTRIES);
  return Number.isInteger(parsed) && parsed >= 10 ? parsed : MAX_CACHE_ENTRIES;
}

function isReusableCommentarySafe(text, ball = null) {
  if (typeof text !== 'string') return false;
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > MAX_COMMENTARY_LENGTH) return false;
  if (STATEFUL_TEXT_REGEX.test(trimmed)) return false;

  if (ball) {
    if (ball.is_wicket && INVENTED_DISMISSAL_REGEX.test(trimmed)) {
      return false;
    }
    if (!ball.is_wicket && WICKET_CLAIM_REGEX.test(trimmed)) {
      return false;
    }
    if (ball.extra_type === 'wide' && /\bhits?\b/i.test(trimmed)) {
      return false;
    }
    if (!ball.extra_type && /\b(wide|no[\s-]*ball)\b/i.test(trimmed)) {
      return false;
    }
  }
  return true;
}

// Build a normalized key from delivery facts + provider + model + prompt version only.
function buildCommentaryCacheKey(
  ball,
  model,
  promptVersion = PROMPT_VERSION,
  provider = 'gemini'
) {
  const parts = [
    String(promptVersion || PROMPT_VERSION).trim(),
    String(provider || 'gemini').trim().toLowerCase(),
    String(model || 'gemini-3.5-flash-lite').trim().toLowerCase(),
    String(ball.batter || '').trim(),
    String(ball.bowler || '').trim(),
    String(Number(ball.runs || 0)),
    ball.is_wicket ? '1' : '0',
    String(ball.extra_type || 'none').trim().toLowerCase(),
    String(Number(ball.extra_runs || 0)),
  ];
  return parts.join('|');
}

async function getCachedCommentary(
  ball,
  {
    provider = 'gemini',
    model = 'gemini-3.5-flash-lite',
    promptVersion = PROMPT_VERSION,
    targetPool = pool,
  } = {}
) {
  const cacheKey = buildCommentaryCacheKey(ball, model, promptVersion, provider);
  const res = await targetPool.query(
    `SELECT id, commentary, variation_index
     FROM ai_commentary_cache
     WHERE cache_key = $1
     ORDER BY last_used_at ASC, id ASC
     LIMIT 1`,
    [cacheKey]
  );

  if (res.rows.length === 0) {
    return null;
  }

  const hit = res.rows[0];
  await targetPool.query('UPDATE ai_commentary_cache SET last_used_at = NOW() WHERE id = $1', [
    hit.id,
  ]);

  return {
    commentary: hit.commentary,
    cacheKey,
    variationIndex: hit.variation_index,
    provider,
  };
}

async function saveCachedCommentary(
  ball,
  commentary,
  {
    provider = 'gemini',
    model = 'gemini-3.5-flash-lite',
    promptVersion = PROMPT_VERSION,
    targetPool = pool,
  } = {}
) {
  if (!isReusableCommentarySafe(commentary, ball)) {
    return false;
  }

  const clean = commentary.replace(/\s+/g, ' ').trim();
  const cacheKey = buildCommentaryCacheKey(ball, model, promptVersion, provider);
  const maxEntries = getCacheMaxEntries();

  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query(
      `SELECT id, variation_index, commentary, last_used_at
       FROM ai_commentary_cache
       WHERE cache_key = $1
       ORDER BY variation_index ASC`,
      [cacheKey]
    );

    if (existingRes.rows.some((r) => r.commentary === clean)) {
      await client.query('COMMIT');
      return true;
    }

    if (existingRes.rows.length < MAX_VARIATIONS_PER_KEY) {
      const usedIndexes = new Set(existingRes.rows.map((r) => r.variation_index));
      let nextIdx = 0;
      while (usedIndexes.has(nextIdx)) nextIdx += 1;

      await client.query(
        `INSERT INTO ai_commentary_cache (cache_key, variation_index, commentary, provider, model, prompt_version)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (cache_key, variation_index) DO UPDATE
         SET commentary = EXCLUDED.commentary,
             provider = EXCLUDED.provider,
             last_used_at = NOW()`,
        [cacheKey, nextIdx, clean, String(provider), String(model), String(promptVersion)]
      );
    } else {
      const oldest = [...existingRes.rows].sort(
        (a, b) => new Date(a.last_used_at) - new Date(b.last_used_at)
      )[0];
      await client.query(
        `UPDATE ai_commentary_cache
         SET commentary = $1, last_used_at = NOW()
         WHERE id = $2`,
        [clean, oldest.id]
      );
    }

    // Enforce bounded total cache size using LRU eviction.
    await client.query(
      `DELETE FROM ai_commentary_cache
       WHERE id IN (
         SELECT id FROM ai_commentary_cache
         ORDER BY last_used_at DESC, id DESC
         OFFSET $1
       )`,
      [maxEntries]
    );

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  PROMPT_VERSION,
  MAX_CACHE_ENTRIES,
  MAX_VARIATIONS_PER_KEY,
  isReusableCommentarySafe,
  buildCommentaryCacheKey,
  getCachedCommentary,
  saveCachedCommentary,
};

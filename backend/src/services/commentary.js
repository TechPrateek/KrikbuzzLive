const pool = require('../db');
const { ballEvents, hasActiveViewersOrActivity } = require('./simulator');
const {
  getAiConfig,
  requestCompletion,
  isInteractivePriorityActive,
  getRateLimitRemainingMs,
  resetAiQuotaState,
} = require('./ai');
const {
  isReusableCommentarySafe,
  getCachedCommentary,
  saveCachedCommentary,
} = require('./commentaryCache');

const MAX_COMMENTARY_LENGTH = 160;
const MAX_QUEUE_SIZE = 20;
const MAX_CONCURRENCY = 2;
const DEFAULT_BATCH_SIZE = 3;
const DEFAULT_BATCH_WAIT_MS = 6500;

const pendingQueue = [];
const queuedKeys = new Set();
const inFlightKeys = new Set();
let activeWorkers = 0;
let batchFlushTimer = null;
let idleWaiters = [];

const metrics = {
  freshAi: 0,
  cachedAi: 0,
  fallback: 0,
  cacheHits: 0,
  cacheMisses: 0,
};

function getBatchSize() {
  const parsed = Number(process.env.AI_COMMENTARY_BATCH_SIZE);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 5 ? parsed : DEFAULT_BATCH_SIZE;
}

function getBatchWaitMs() {
  const parsed = Number(process.env.AI_COMMENTARY_BATCH_WAIT_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_BATCH_WAIT_MS;
}

function notifyIdleIfEmpty() {
  if (activeWorkers === 0 && pendingQueue.length === 0 && !batchFlushTimer) {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}

function waitForCommentaryIdle() {
  if (activeWorkers === 0 && pendingQueue.length === 0 && !batchFlushTimer) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

function resetCommentaryQueue() {
  if (batchFlushTimer) {
    clearTimeout(batchFlushTimer);
    batchFlushTimer = null;
  }
  pendingQueue.length = 0;
  queuedKeys.clear();
  inFlightKeys.clear();
  metrics.freshAi = 0;
  metrics.cachedAi = 0;
  metrics.fallback = 0;
  metrics.cacheHits = 0;
  metrics.cacheMisses = 0;
  resetAiQuotaState();
}

function getCommentaryQueueStats() {
  return {
    queued: pendingQueue.length,
    activeWorkers,
    inFlight: inFlightKeys.size,
  };
}

function getCommentaryMetrics() {
  return { ...metrics };
}

function generateFallbackCommentary(ball) {
  const batter = ball.batter || 'Batter';
  const bowler = ball.bowler || 'Bowler';
  const runs = Number(ball.runs || 0);
  const extraRuns = Number(ball.extra_runs || 0);
  let text;

  if (ball.is_wicket) {
    text = `Wicket! ${batter} is dismissed off ${bowler}.`;
  } else if (ball.extra_type === 'wide') {
    const total = (extraRuns || 1) + runs;
    text = `Wide ball from ${bowler}, ${total} extra run${total === 1 ? '' : 's'}.`;
  } else if (ball.extra_type === 'noball') {
    if (runs > 0) {
      text = `No-ball by ${bowler}! ${batter} takes ${runs} run${runs === 1 ? '' : 's'} plus the extra.`;
    } else {
      const extra = extraRuns || 1;
      text = `No-ball from ${bowler}, ${extra} extra run${extra === 1 ? '' : 's'}.`;
    }
  } else if (ball.extra_type === 'bye' || ball.extra_type === 'legbye') {
    const label = ball.extra_type === 'bye' ? 'Bye' : 'Leg-bye';
    text = `${label} off ${bowler}, ${extraRuns} run${extraRuns === 1 ? '' : 's'} added.`;
  } else if (runs === 6) {
    text = `Six! ${batter} launches ${bowler} for maximum runs!`;
  } else if (runs === 4) {
    text = `Four runs for ${batter} off ${bowler}!`;
  } else if (runs === 2 || runs === 3) {
    text = `${runs} runs taken by ${batter} off ${bowler}.`;
  } else if (runs === 1) {
    text = `Single for ${batter} off ${bowler}.`;
  } else {
    text = `Dot ball, tight delivery from ${bowler} to ${batter}.`;
  }

  return text.slice(0, MAX_COMMENTARY_LENGTH);
}

function sanitizeAiCommentary(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const collapsed = raw.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '').trim();
  if (!collapsed || collapsed.length > MAX_COMMENTARY_LENGTH) {
    return null;
  }
  return collapsed;
}

// Validate a batched JSON array: reject unknown, duplicate, stateful, or invalid seq entries.
function parseBatchCommentaryResponse(raw, expectedSeqs) {
  if (typeof raw !== 'string') {
    return { validMap: new Map(), error: 'non_string' };
  }

  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { validMap: new Map(), error: 'malformed_json' };
  }

  if (!Array.isArray(parsed)) {
    return { validMap: new Map(), error: 'expected_array' };
  }

  const expectedSet = new Set(expectedSeqs);
  const seenCount = new Map();
  const rawBySeq = new Map();

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const seq = Number(item.seq);
    if (!Number.isInteger(seq) || !expectedSet.has(seq)) {
      continue;
    }
    seenCount.set(seq, (seenCount.get(seq) || 0) + 1);
    rawBySeq.set(seq, item.commentary);
  }

  const validMap = new Map();
  for (const seq of expectedSeqs) {
    if (seenCount.get(seq) !== 1) {
      continue;
    }
    const cleaned = sanitizeAiCommentary(rawBySeq.get(seq));
    if (cleaned && isReusableCommentarySafe(cleaned)) {
      validMap.set(seq, cleaned);
    }
  }

  return { validMap, error: null };
}

async function tryCacheForBall(ball, { model, targetPool = pool } = {}) {
  try {
    const cached = await getCachedCommentary(ball, { model, targetPool });
    if (cached) {
      metrics.cacheHits += 1;
      return cached.commentary;
    }
  } catch {
    // Non-fatal cache error: treat as cache miss.
  }
  metrics.cacheMisses += 1;
  return null;
}

async function generateBatchCommentary(balls, options = {}) {
  const results = new Map();
  if (!Array.isArray(balls) || balls.length === 0) {
    return results;
  }

  const { model } = getAiConfig();
  const targetPool = options.targetPool || pool;

  const fillFallback = (targetBalls, reason) => {
    for (const ball of targetBalls) {
      if (!results.has(ball.seq)) {
        results.set(ball.seq, {
          commentary: generateFallbackCommentary(ball),
          source: 'fallback',
          reason,
        });
      }
    }
    return results;
  };

  // Step 1: Check persistent PostgreSQL commentary cache before calling Gemini.
  const uncachedBalls = [];
  for (const ball of balls) {
    if (!options.skipCache) {
      const hitText = await tryCacheForBall(ball, { model, targetPool });
      if (hitText) {
        results.set(ball.seq, { commentary: hitText, source: 'cache', reason: null });
        continue;
      }
    }
    uncachedBalls.push(ball);
  }

  if (uncachedBalls.length === 0) {
    return results;
  }

  // Step 2: Do not spend fresh AI calls when no viewers or recent match activity exist.
  const matchId = uncachedBalls[0].match_id || 'demo';
  if (!options.ignoreViewerPolicy && !hasActiveViewersOrActivity(matchId)) {
    return fillFallback(uncachedBalls, 'idle_no_viewers');
  }

  if (getRateLimitRemainingMs() > 0) {
    return fillFallback(uncachedBalls, 'rate_limit_cooldown');
  }
  if (isInteractivePriorityActive() && !options.ignorePriority) {
    return fillFallback(uncachedBalls, 'interactive_priority');
  }

  // Prompt generates reusable delivery-level lines without overs, innings, or scores.
  const systemPrompt = [
    'You are a concise cricket ball-by-ball commentator.',
    'You will receive 1 to 5 deliveries as JSON.',
    'Return ONLY a JSON array of objects matching [{"seq": <integer>, "commentary": "<line>"}].',
    'Write ONE complete, engaging English sentence (maximum 160 characters) for EACH seq.',
    'Use ONLY the factual batter, bowler, runs, wicket, and extra fields of that specific seq.',
    'Never mention over numbers, ball numbers, innings, team scores, targets, shot types, or match situation.',
  ].join(' ');

  const payload = uncachedBalls.map((ball) => ({
    seq: ball.seq,
    batter: ball.batter,
    bowler: ball.bowler,
    runs: Number(ball.runs || 0),
    is_wicket: Boolean(ball.is_wicket),
    extra_type: ball.extra_type || null,
    extra_runs: Number(ball.extra_runs || 0),
  }));

  try {
    const raw = await requestCompletion({
      systemPrompt,
      userPrompt: JSON.stringify(payload),
      jsonMode: true,
      maxTokens: Math.max(120, uncachedBalls.length * 90),
      temperature: 0.4,
      priority: 'background',
      category: 'commentary',
      enforceQuota: options.enforceQuota,
      skipQuota: options.skipQuota,
      targetPool,
      fetchImpl: options.fetchImpl,
    });

    const { validMap, error } = parseBatchCommentaryResponse(
      raw,
      uncachedBalls.map((b) => b.seq)
    );

    if (error) {
      return fillFallback(uncachedBalls, error);
    }

    for (const ball of uncachedBalls) {
      const cleaned = validMap.get(ball.seq);
      if (cleaned) {
        if (!options.skipCache) {
          await saveCachedCommentary(ball, cleaned, { model, targetPool }).catch(() => {});
        }
        results.set(ball.seq, { commentary: cleaned, source: 'ai', reason: null });
      } else {
        results.set(ball.seq, {
          commentary: generateFallbackCommentary(ball),
          source: 'fallback',
          reason: 'invalid_or_missing_seq',
        });
      }
    }

    return results;
  } catch (err) {
    return fillFallback(uncachedBalls, err.code || 'ai_error');
  }
}

async function generateBallCommentary(ball, options = {}) {
  const batchResults = await generateBatchCommentary([ball], options);
  return (
    batchResults.get(ball.seq) || {
      commentary: generateFallbackCommentary(ball),
      source: 'fallback',
      reason: 'ai_error',
    }
  );
}

async function persistAndBroadcastCommentary(ball, commentary, source = 'fallback', reason = null) {
  if (source === 'ai') {
    metrics.freshAi += 1;
    console.info(`Commentary [ai] for ${ball.match_id}#${ball.seq}`);
  } else if (source === 'cache') {
    metrics.cachedAi += 1;
    console.info(`Commentary [cached-ai] for ${ball.match_id}#${ball.seq}`);
  } else {
    metrics.fallback += 1;
    if (reason && reason !== 'AI_NOT_CONFIGURED' && reason !== 'AI_DISABLED') {
      console.warn(`Commentary [fallback] for ${ball.match_id}#${ball.seq}: ${reason}`);
    }
  }

  try {
    await pool.query(
      `UPDATE balls
       SET commentary = $1
       WHERE match_id = $2 AND seq = $3 AND commentary IS NULL`,
      [commentary, ball.match_id, ball.seq]
    );
  } catch (err) {
    console.error(`Failed to persist commentary for ${ball.match_id}#${ball.seq}:`, err.message);
    return;
  }

  ballEvents.emit('commentary', {
    matchId: ball.match_id,
    seq: ball.seq,
    commentary,
  });
}

function scheduleBatchFlush() {
  if (batchFlushTimer || pendingQueue.length === 0) {
    return;
  }
  const waitMs = getBatchWaitMs();
  if (waitMs === 0) {
    pumpQueue(true);
    return;
  }
  batchFlushTimer = setTimeout(() => {
    batchFlushTimer = null;
    pumpQueue(true);
    notifyIdleIfEmpty();
  }, waitMs);
}

function pumpQueue(forceFlush = false) {
  const batchSize = getBatchSize();

  while (activeWorkers < MAX_CONCURRENCY && pendingQueue.length > 0) {
    if (!forceFlush && pendingQueue.length < batchSize) {
      scheduleBatchFlush();
      break;
    }

    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer);
      batchFlushTimer = null;
    }

    const jobs = pendingQueue.splice(0, batchSize);
    for (const job of jobs) {
      queuedKeys.delete(job.key);
      inFlightKeys.add(job.key);
    }
    activeWorkers += 1;

    (async () => {
      try {
        const balls = jobs.map((j) => j.ball);
        const batchResults = await generateBatchCommentary(balls);

        for (const job of jobs) {
          const result = batchResults.get(job.ball.seq) || {
            commentary: generateFallbackCommentary(job.ball),
            source: 'fallback',
            reason: 'missing_result',
          };

          await persistAndBroadcastCommentary(
            job.ball,
            result.commentary,
            result.source,
            result.reason
          );
        }
      } catch (err) {
        console.error('Commentary batch worker error:', err.message);
      } finally {
        for (const job of jobs) {
          inFlightKeys.delete(job.key);
        }
        activeWorkers -= 1;
        notifyIdleIfEmpty();
        pumpQueue(forceFlush);
      }
    })();
  }
}

function enqueueCommentaryJob(ball) {
  if (!ball || !ball.match_id || !Number.isInteger(ball.seq)) {
    return false;
  }
  if (process.env.COMMENTARY_ENABLED === 'false') {
    return false;
  }

  const key = `${ball.match_id}:${ball.seq}`;
  if (queuedKeys.has(key) || inFlightKeys.has(key)) {
    return false;
  }

  // Keep queue strictly bounded; overflow balls fall back immediately without queuing AI requests.
  if (pendingQueue.length >= MAX_QUEUE_SIZE) {
    console.warn(`Commentary queue full (${MAX_QUEUE_SIZE}); using fallback for ${key}`);
    void persistAndBroadcastCommentary(
      ball,
      generateFallbackCommentary(ball),
      'fallback',
      'queue_full'
    );
    return false;
  }

  queuedKeys.add(key);
  pendingQueue.push({ ball, key });
  pumpQueue(false);
  return true;
}

// Schedule commentary after WebSocket 'ball' fan-out so broadcasts and simulator ticks never wait.
ballEvents.on('ball', (ball) => {
  setImmediate(() => {
    enqueueCommentaryJob(ball);
  });
});

module.exports = {
  MAX_COMMENTARY_LENGTH,
  MAX_QUEUE_SIZE,
  MAX_CONCURRENCY,
  DEFAULT_BATCH_SIZE,
  DEFAULT_BATCH_WAIT_MS,
  generateFallbackCommentary,
  sanitizeAiCommentary,
  parseBatchCommentaryResponse,
  generateBatchCommentary,
  generateBallCommentary,
  enqueueCommentaryJob,
  waitForCommentaryIdle,
  resetCommentaryQueue,
  getCommentaryQueueStats,
  getCommentaryMetrics,
};

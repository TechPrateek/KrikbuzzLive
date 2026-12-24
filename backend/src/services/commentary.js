const pool = require('../db');
const { ballEvents } = require('./simulator');
const {
  requestCompletion,
  isInteractivePriorityActive,
  getRateLimitRemainingMs,
  resetAiQuotaState,
} = require('./ai');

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
  resetAiQuotaState();
}

function getCommentaryQueueStats() {
  return {
    queued: pendingQueue.length,
    activeWorkers,
    inFlight: inFlightKeys.size,
  };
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

// Validate a batched JSON array: reject unknown, duplicate, or invalid seq entries strictly.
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
      // Reject missing or duplicate seq entries cleanly; caller falls back per-seq.
      continue;
    }
    const cleaned = sanitizeAiCommentary(rawBySeq.get(seq));
    if (cleaned) {
      validMap.set(seq, cleaned);
    }
  }

  return { validMap, error: null };
}

async function generateBatchCommentary(balls, options = {}) {
  const results = new Map();
  if (!Array.isArray(balls) || balls.length === 0) {
    return results;
  }

  const fillFallback = (reason) => {
    for (const ball of balls) {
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

  if (getRateLimitRemainingMs() > 0) {
    return fillFallback('rate_limit_cooldown');
  }
  if (isInteractivePriorityActive() && !options.ignorePriority) {
    return fillFallback('interactive_priority');
  }

  const systemPrompt = [
    'You are a concise cricket ball-by-ball commentator.',
    'You will receive 1 to 5 deliveries as JSON.',
    'Return ONLY a JSON array of objects matching [{"seq": <integer>, "commentary": "<line>"}].',
    'Write ONE complete, engaging English sentence (maximum 160 characters) for EACH seq.',
    'Refer ONLY to the factual fields of that specific seq.',
    'Never invent shot types (driven, pulled, cut, swept), shot direction, fielding details, dismissal type, batter total score ("for a duck"), or match-situation claims.',
  ].join(' ');

  const payload = balls.map((ball) => ({
    seq: ball.seq,
    over: Number(ball.over) + 1,
    ball_in_over: ball.ball_in_over,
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
      maxTokens: Math.max(120, balls.length * 90),
      temperature: 0.4,
      priority: 'background',
      fetchImpl: options.fetchImpl,
    });

    const { validMap, error } = parseBatchCommentaryResponse(
      raw,
      balls.map((b) => b.seq)
    );

    if (error) {
      return fillFallback(error);
    }

    for (const ball of balls) {
      const cleaned = validMap.get(ball.seq);
      if (cleaned) {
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
    return fillFallback(err.code || 'ai_error');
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

async function persistAndBroadcastCommentary(ball, commentary) {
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

          if (result.source === 'ai') {
            console.info(`Commentary [ai] for ${job.ball.match_id}#${job.ball.seq}`);
          } else if (result.reason !== 'AI_NOT_CONFIGURED' && result.reason !== 'AI_DISABLED') {
            console.warn(
              `Commentary [fallback] for ${job.ball.match_id}#${job.ball.seq}: ${result.reason}`
            );
          }
          await persistAndBroadcastCommentary(job.ball, result.commentary);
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
    void persistAndBroadcastCommentary(ball, generateFallbackCommentary(ball));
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
};

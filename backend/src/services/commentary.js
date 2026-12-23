const pool = require('../db');
const { ballEvents } = require('./simulator');
const { requestCompletion } = require('./ai');

const MAX_COMMENTARY_LENGTH = 160;
const MAX_QUEUE_SIZE = 20;
const MAX_CONCURRENCY = 2;
const RATE_LIMIT_COOLDOWN_MS = 15000;
const DEFAULT_MIN_AI_INTERVAL_MS = 5000;

const pendingQueue = [];
const queuedKeys = new Set();
const inFlightKeys = new Set();
let activeWorkers = 0;
let rateLimitUntil = 0;
let nextCommentarySlotAt = 0;
let idleWaiters = [];

function notifyIdleIfEmpty() {
  if (activeWorkers === 0 && pendingQueue.length === 0) {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}

function waitForCommentaryIdle() {
  if (activeWorkers === 0 && pendingQueue.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

function resetCommentaryQueue() {
  pendingQueue.length = 0;
  queuedKeys.clear();
  inFlightKeys.clear();
  rateLimitUntil = 0;
  nextCommentarySlotAt = 0;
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

async function generateBallCommentary(ball, options = {}) {
  if (Date.now() < rateLimitUntil) {
    return {
      commentary: generateFallbackCommentary(ball),
      source: 'fallback',
      reason: 'rate_limit_cooldown',
    };
  }

  // Pace commentary calls (<= ~12/min by default) to reserve free-tier RPM headroom for chat moderation.
  const minIntervalRaw = process.env.AI_COMMENTARY_MIN_INTERVAL_MS;
  const minIntervalMs =
    minIntervalRaw !== undefined && Number.isFinite(Number(minIntervalRaw))
      ? Math.max(0, Number(minIntervalRaw))
      : options.fetchImpl
        ? 0
        : DEFAULT_MIN_AI_INTERVAL_MS;

  if (minIntervalMs > 0 && !options.ignorePacing) {
    const now = Date.now();
    if (now < nextCommentarySlotAt) {
      return {
        commentary: generateFallbackCommentary(ball),
        source: 'fallback',
        reason: 'rpm_budget_pacing',
      };
    }
    nextCommentarySlotAt = now + minIntervalMs;
  }

  const systemPrompt = [
    'You are a concise cricket ball-by-ball commentator.',
    'Write ONE complete, engaging English sentence (maximum 160 characters).',
    'Use ONLY the factual fields provided.',
    'Never invent shot types (driven, pulled, cut, swept), shot direction, fielding details, dismissal type, batter total score ("for a duck"), or match-situation claims.',
    'Return plain text only with no quotes or markdown.',
  ].join(' ');

  const userPrompt = [
    `Over: ${Number(ball.over) + 1}, Ball: ${ball.ball_in_over}`,
    `Batter: ${ball.batter}`,
    `Bowler: ${ball.bowler}`,
    `Runs: ${ball.runs}`,
    `Wicket: ${Boolean(ball.is_wicket)}`,
    `Extra type: ${ball.extra_type || 'none'}`,
    `Extra runs: ${Number(ball.extra_runs || 0)}`,
  ].join('\n');

  try {
    const raw = await requestCompletion({
      systemPrompt,
      userPrompt,
      jsonMode: false,
      maxTokens: 120,
      temperature: 0.4,
      fetchImpl: options.fetchImpl,
    });

    const cleaned = sanitizeAiCommentary(raw);
    if (!cleaned) {
      return {
        commentary: generateFallbackCommentary(ball),
        source: 'fallback',
        reason: 'invalid_ai_output',
      };
    }

    return {
      commentary: cleaned,
      source: 'ai',
      reason: null,
    };
  } catch (err) {
    if (err.code === 'AI_RATE_LIMIT') {
      rateLimitUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
    }
    return {
      commentary: generateFallbackCommentary(ball),
      source: 'fallback',
      reason: err.code || 'ai_error',
    };
  }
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

function pumpQueue() {
  while (activeWorkers < MAX_CONCURRENCY && pendingQueue.length > 0) {
    const job = pendingQueue.shift();
    queuedKeys.delete(job.key);
    inFlightKeys.add(job.key);
    activeWorkers += 1;

    (async () => {
      try {
        const result = await generateBallCommentary(job.ball);
        if (result.source === 'ai') {
          console.info(`Commentary [ai] for ${job.ball.match_id}#${job.ball.seq}`);
        } else if (result.reason !== 'AI_NOT_CONFIGURED' && result.reason !== 'AI_DISABLED') {
          console.warn(
            `Commentary [fallback] for ${job.ball.match_id}#${job.ball.seq}: ${result.reason}`
          );
        }
        await persistAndBroadcastCommentary(job.ball, result.commentary);
      } catch (err) {
        console.error(`Commentary worker error for ${job.ball.match_id}#${job.ball.seq}:`, err.message);
      } finally {
        inFlightKeys.delete(job.key);
        activeWorkers -= 1;
        notifyIdleIfEmpty();
        pumpQueue();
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
  pumpQueue();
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
  generateFallbackCommentary,
  sanitizeAiCommentary,
  generateBallCommentary,
  enqueueCommentaryJob,
  waitForCommentaryIdle,
  resetCommentaryQueue,
  getCommentaryQueueStats,
};

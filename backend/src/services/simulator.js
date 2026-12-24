const EventEmitter = require('events');
const pool = require('../db');

// Shared emitter so Day 3 WebSocket broadcasting can subscribe without polling DB.
const ballEvents = new EventEmitter();

const BATTERS = [
  'Rohit Sharma',
  'Shubman Gill',
  'Virat Kohli',
  'Suryakumar Yadav',
  'KL Rahul',
  'Hardik Pandya',
  'Ravindra Jadeja',
];

const BOWLERS = [
  'Mitchell Starc',
  'Pat Cummins',
  'Josh Hazlewood',
  'Adam Zampa',
  'Glenn Maxwell',
];

const MAX_OVERS = 20;
const MAX_LEGAL_BALLS = MAX_OVERS * 6;
const MAX_WICKETS = 10;
const CYCLE_PAUSE_MS = 10000;
const IDLE_TIMEOUT_MS = 180 * 1000;
const MATCH_ACTIVITY_WINDOW_MS = 120 * 1000;

function getSimulatorMode() {
  const raw = (process.env.SIMULATOR_MODE || 'always-live').trim().toLowerCase();
  return raw === 'viewer-driven' ? 'viewer-driven' : 'always-live';
}
// Per-match state, lock, timer, viewer count, and activity timestamps keep one timer per match.
const matchStates = new Map();
const matchLocks = new Map();
const activeTimers = new Map();
const runningTicks = new Set();
const idleDeadlines = new Map();
const viewerCounts = new Map();
const lastMatchActivity = new Map();

function nextBall(state) {
  const matchId = state.matchId || 'demo';
  const over = Math.floor(state.legalBalls / 6);
  const ballInOver = (state.legalBalls % 6) + 1;

  // Alternate between two batters at the crease and keep one bowler per over.
  const strikerIndex = (state.wickets + (state.legalBalls % 2)) % BATTERS.length;
  const batter = BATTERS[strikerIndex];
  const bowler = BOWLERS[over % BOWLERS.length];

  let runs = 0;
  let extraType = null;
  let extraRuns = 0;
  let isWicket = false;
  let isLegal = true;

  // ~6% chance of an illegal delivery (wide or noball) that adds 1 extra run.
  if (Math.random() < 0.06) {
    extraType = Math.random() < 0.5 ? 'wide' : 'noball';
    extraRuns = 1;
    isLegal = false;
  } else {
    const roll = Math.random();
    if (roll < 0.35) {
      runs = 0;
    } else if (roll < 0.65) {
      runs = 1;
    } else if (roll < 0.75) {
      runs = 2;
    } else if (roll < 0.88) {
      runs = 4;
    } else if (roll < 0.95) {
      runs = 6;
    } else {
      runs = 0;
      isWicket = true;
    }
  }

  const nextSeq = state.seq + 1;
  const updatedLegalBalls = state.legalBalls + (isLegal ? 1 : 0);
  const updatedWickets = state.wickets + (isWicket ? 1 : 0);
  const updatedRuns = Number(state.runs || 0) + runs + extraRuns;
  const currentTarget =
    state.innings === 2 && Number.isFinite(Number(state.target)) && state.target !== null
      ? Number(state.target)
      : null;

  let nextCycle = state.cycle;
  let nextInnings = state.innings;
  let nextLegalBalls = updatedLegalBalls;
  let nextWickets = updatedWickets;
  let nextRuns = updatedRuns;
  let nextTarget = currentTarget;
  let inningsEnded = null;

  const targetAchieved = currentTarget !== null && updatedRuns >= currentTarget;
  const inningsFinished =
    updatedLegalBalls >= MAX_LEGAL_BALLS ||
    updatedWickets >= MAX_WICKETS ||
    targetAchieved;

  if (inningsFinished) {
    inningsEnded = state.innings;
    nextLegalBalls = 0;
    nextWickets = 0;
    nextRuns = 0;

    if (state.innings === 1) {
      nextInnings = 2;
      nextTarget = updatedRuns + 1;
    } else {
      // Loop back to innings 1 in a new cycle instead of wiping historical balls.
      nextInnings = 1;
      nextCycle = state.cycle + 1;
      nextTarget = null;
    }
  }

  return {
    ball: {
      match_id: matchId,
      seq: nextSeq,
      cycle: state.cycle,
      innings: state.innings,
      over,
      ball_in_over: ballInOver,
      batter,
      bowler,
      runs,
      extra_type: extraType,
      extra_runs: extraRuns,
      is_wicket: isWicket,
      is_legal: isLegal,
      commentary: null,
    },
    nextState: {
      matchId,
      seq: nextSeq,
      cycle: nextCycle,
      innings: nextInnings,
      legalBalls: nextLegalBalls,
      wickets: nextWickets,
      runs: nextRuns,
      target: nextTarget,
    },
    inningsEnded,
  };
}

async function loadMatchState(matchId, client = pool) {
  // Resume from the highest seq in DB so server restarts never collide on (match_id, seq).
  const maxRes = await client.query(
    `SELECT COALESCE(MAX(seq), 0)::int AS max_seq,
            COALESCE(MAX(cycle), 1)::int AS max_cycle
     FROM balls
     WHERE match_id = $1`,
    [matchId]
  );

  const { max_seq: maxSeq, max_cycle: maxCycle } = maxRes.rows[0];
  if (maxSeq === 0) {
    return {
      matchId,
      seq: 0,
      cycle: 1,
      innings: 1,
      legalBalls: 0,
      wickets: 0,
      runs: 0,
      target: null,
      pauseUntil: 0,
    };
  }

  const inningsRes = await client.query(
    `SELECT innings,
            COALESCE(SUM(runs + extra_runs), 0)::int AS total_runs,
            COUNT(*) FILTER (WHERE is_legal)::int AS legal_balls,
            COUNT(*) FILTER (WHERE is_wicket)::int AS wickets
     FROM balls
     WHERE match_id = $1 AND cycle = $2
     GROUP BY innings
     ORDER BY innings DESC
     LIMIT 2`,
    [matchId, maxCycle]
  );

  const latest = inningsRes.rows[0];
  const inn1 = inningsRes.rows.find((row) => Number(row.innings) === 1);
  let cycle = maxCycle;
  let innings = latest ? Number(latest.innings) : 1;
  let legalBalls = latest ? Number(latest.legal_balls) : 0;
  let wickets = latest ? Number(latest.wickets) : 0;
  let runs = latest ? Number(latest.total_runs || 0) : 0;
  let target = innings === 2 && inn1 ? Number(inn1.total_runs || 0) + 1 : null;

  const targetAchieved = innings === 2 && target !== null && runs >= target;
  if (legalBalls >= MAX_LEGAL_BALLS || wickets >= MAX_WICKETS || targetAchieved) {
    legalBalls = 0;
    wickets = 0;
    if (innings === 1) {
      innings = 2;
      target = runs + 1;
      runs = 0;
    } else {
      innings = 1;
      cycle += 1;
      runs = 0;
      target = null;
    }
  }

  return {
    matchId,
    seq: maxSeq,
    cycle,
    innings,
    legalBalls,
    wickets,
    runs,
    target,
    pauseUntil: 0,
  };
}

function withMatchLock(matchId, task) {
  const prev = matchLocks.get(matchId) || Promise.resolve();
  const next = prev.then(task, task);
  matchLocks.set(matchId, next.catch(() => {}));
  return next;
}

async function insertSimulatedBalls(matchId, count, options = {}) {
  const { respectPause = false } = options;

  return withMatchLock(matchId, async () => {
    const client = await pool.connect();
    const inserted = [];
    let workingState = matchStates.get(matchId);

    try {
      await client.query('BEGIN');

      // Lock the match row so ball inserts and prediction checks never race on over start.
      const matchRes = await client.query(
        'SELECT id FROM matches WHERE id = $1 FOR UPDATE',
        [matchId]
      );
      if (matchRes.rows.length === 0) {
        throw new Error(`Match not found: ${matchId}`);
      }

      if (!workingState) {
        workingState = await loadMatchState(matchId, client);
      }

      if (respectPause && Date.now() < workingState.pauseUntil) {
        await client.query('COMMIT');
        matchStates.set(matchId, workingState);
        return [];
      }

      for (let i = 0; i < count; i += 1) {
        const { ball, nextState, inningsEnded } = nextBall(workingState);

        const result = await client.query(
          `INSERT INTO balls (
             match_id, seq, cycle, innings, "over", ball_in_over,
             batter, bowler, runs, extra_type, extra_runs,
             is_wicket, is_legal, commentary
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING seq, match_id, cycle, innings, "over", ball_in_over,
                     batter, bowler, runs, extra_type, extra_runs,
                     is_wicket, is_legal, commentary, created_at`,
          [
            ball.match_id,
            ball.seq,
            ball.cycle,
            ball.innings,
            ball.over,
            ball.ball_in_over,
            ball.batter,
            ball.bowler,
            ball.runs,
            ball.extra_type,
            ball.extra_runs,
            ball.is_wicket,
            ball.is_legal,
            ball.commentary,
          ]
        );

        inserted.push(result.rows[0]);

        // Pause ~10s after innings 2 completes in background mode so fans can see the final score.
        const pauseUntil =
          respectPause && inningsEnded === 2 ? Date.now() + CYCLE_PAUSE_MS : 0;
        workingState = { ...nextState, pauseUntil };
      }

      await client.query('COMMIT');
      matchStates.set(matchId, workingState);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // Emit only after COMMIT so subscribers and async scoring always see committed rows.
    for (const savedBall of inserted) {
      ballEvents.emit('ball', savedBall);
    }

    return inserted;
  });
}

async function runSimulatorTick(matchId) {
  const mode = getSimulatorMode();

  if (mode === 'viewer-driven') {
    const viewers = viewerCounts.get(matchId) || 0;
    const deadline = idleDeadlines.get(matchId) || 0;

    if (viewers > 0) {
      // Keep extending the deadline while viewers are connected so idle countdown starts after the last leaves.
      idleDeadlines.set(matchId, Date.now() + IDLE_TIMEOUT_MS);
    } else if (Date.now() >= deadline) {
      stopSimulator(matchId);
      console.log(`Simulator paused (${matchId} idle deadline reached)`);
      return;
    }
  }

  // Prevent overlapping ticks if a DB insert takes longer than 3 seconds.
  if (runningTicks.has(matchId)) {
    return;
  }

  runningTicks.add(matchId);
  try {
    // Only viewer-driven mode keeps the 10s cycle pause; always-live starts next cycle on next tick.
    await insertSimulatedBalls(matchId, 1, {
      respectPause: mode === 'viewer-driven',
    });
  } catch (err) {
    console.error(`Simulator tick error for match "${matchId}":`, err.message);
  } finally {
    runningTicks.delete(matchId);
  }
}

function startSimulator(matchId = 'demo') {
  if (process.env.SIMULATOR_ENABLED === 'false') {
    console.log('Ball simulator disabled via SIMULATOR_ENABLED=false');
    return null;
  }

  // Never start a second interval for a match that already has a running simulator.
  if (activeTimers.has(matchId)) {
    return activeTimers.get(matchId);
  }

  if (getSimulatorMode() === 'viewer-driven' && !idleDeadlines.has(matchId)) {
    idleDeadlines.set(matchId, Date.now() + IDLE_TIMEOUT_MS);
  }

  const timer = setInterval(() => {
    void runSimulatorTick(matchId);
  }, 3000);

  activeTimers.set(matchId, timer);

  // Insert the first ball immediately on start/resume, then continue every 3000 ms.
  void runSimulatorTick(matchId);

  return timer;
}

function touchSimulator(matchId = 'demo') {
  recordMatchActivity(matchId);
  if (process.env.SIMULATOR_ENABLED === 'false') {
    return null;
  }
  if (getSimulatorMode() === 'viewer-driven') {
    idleDeadlines.set(matchId, Date.now() + IDLE_TIMEOUT_MS);
  }
  return startSimulator(matchId);
}

function recordMatchActivity(matchId = 'demo', now = Date.now()) {
  lastMatchActivity.set(matchId, now + MATCH_ACTIVITY_WINDOW_MS);
}

function hasActiveViewersOrActivity(matchId = 'demo', now = Date.now()) {
  if ((viewerCounts.get(matchId) || 0) > 0) {
    return true;
  }
  return now < (lastMatchActivity.get(matchId) || 0);
}

function setViewerCount(matchId, count) {
  const prevCount = viewerCounts.get(matchId) || 0;
  viewerCounts.set(matchId, count);
  if (count > 0) {
    recordMatchActivity(matchId);
  }

  // When the last viewer leaves, start the 180s idle countdown rather than pausing immediately.
  if (prevCount > 0 && count === 0 && activeTimers.has(matchId)) {
    idleDeadlines.set(matchId, Date.now() + IDLE_TIMEOUT_MS);
  }
}

function stopSimulator(matchId = 'demo') {
  const timer = activeTimers.get(matchId);
  if (!timer) {
    return false;
  }
  clearInterval(timer);
  activeTimers.delete(matchId);
  idleDeadlines.delete(matchId);
  return true;
}

function stopAllSimulators() {
  for (const timer of activeTimers.values()) {
    clearInterval(timer);
  }
  activeTimers.clear();
  idleDeadlines.clear();
  viewerCounts.clear();
  lastMatchActivity.clear();
  runningTicks.clear();
  matchStates.clear();
  matchLocks.clear();
}

function isSimulatorRunning(matchId = 'demo') {
  return activeTimers.has(matchId);
}

module.exports = {
  ballEvents,
  getSimulatorMode,
  nextBall,
  insertSimulatedBalls,
  startSimulator,
  touchSimulator,
  recordMatchActivity,
  hasActiveViewersOrActivity,
  setViewerCount,
  stopSimulator,
  stopAllSimulators,
  isSimulatorRunning,
};

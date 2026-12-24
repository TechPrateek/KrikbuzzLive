const pool = require('../db');
const { ballEvents } = require('./simulator');

const VALID_BUCKETS = ['0-5', '6-10', '11+'];
const MAX_OVERS_PER_INNINGS = 20;
const MAX_LEGAL_BALLS_PER_INNINGS = MAX_OVERS_PER_INNINGS * 6;
const MAX_WICKETS_PER_INNINGS = 10;

// Per-match coalescing flags ensure automatic scoring runs sequentially without delaying ball broadcasts.
const scoringInFlight = new Map();
const rescoreQueued = new Set();

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function getBucketForRuns(totalRuns) {
  if (totalRuns <= 5) {
    return '0-5';
  }
  if (totalRuns <= 10) {
    return '6-10';
  }
  return '11+';
}

function computePredictionPoints(predictedBucket, totalRuns) {
  const predictedIdx = VALID_BUCKETS.indexOf(predictedBucket);
  if (predictedIdx === -1) {
    throw new Error(`Invalid prediction bucket: ${predictedBucket}`);
  }

  const actualBucket = getBucketForRuns(totalRuns);
  const actualIdx = VALID_BUCKETS.indexOf(actualBucket);
  const distance = Math.abs(predictedIdx - actualIdx);

  if (distance === 0) {
    return 10;
  }
  if (distance === 1) {
    return 3;
  }
  return 0;
}

function evaluateOverBalls(ballsInOver) {
  let legalBalls = 0;
  let totalRuns = 0;

  for (const ball of ballsInOver || []) {
    totalRuns += Number(ball.runs || 0) + Number(ball.extra_runs || 0);
    const isIllegalExtra = ball.extra_type === 'wide' || ball.extra_type === 'noball';
    if (ball.is_legal !== false && !isIllegalExtra) {
      legalBalls += 1;
    }
  }

  return {
    legalBalls,
    totalRuns,
    isComplete: legalBalls >= 6,
  };
}

function sortLeaderboard(entries) {
  const sorted = [...entries].sort((a, b) => {
    if (b.totalPoints !== a.totalPoints) {
      return b.totalPoints - a.totalPoints;
    }
    if (b.correctPredictions !== a.correctPredictions) {
      return b.correctPredictions - a.correctPredictions;
    }
    if (a.name !== b.name) {
      return a.name < b.name ? -1 : 1;
    }
    return a.userId - b.userId;
  });

  return sorted.map((entry, idx) => ({
    rank: idx + 1,
    userId: entry.userId,
    name: entry.name,
    totalPoints: entry.totalPoints,
    correctPredictions: entry.correctPredictions,
    totalScoredPredictions: entry.totalScoredPredictions,
  }));
}

async function getActiveCycleAndInnings(client, matchId) {
  const maxRes = await client.query(
    'SELECT COALESCE(MAX(cycle), 1)::int AS max_cycle FROM balls WHERE match_id = $1',
    [matchId]
  );
  const maxCycle = maxRes.rows[0].max_cycle;

  const innRes = await client.query(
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

  if (innRes.rows.length === 0) {
    return { currentCycle: maxCycle, activeInnings: 1 };
  }

  const latest = innRes.rows[0];
  const inn1 = innRes.rows.find((row) => Number(row.innings) === 1);
  const target = Number(latest.innings) === 2 && inn1 ? Number(inn1.total_runs || 0) + 1 : null;
  const chaseCompleted = target !== null && Number(latest.total_runs || 0) >= target;

  if (
    latest.legal_balls >= MAX_LEGAL_BALLS_PER_INNINGS ||
    latest.wickets >= MAX_WICKETS_PER_INNINGS ||
    chaseCompleted
  ) {
    if (Number(latest.innings) === 1) {
      return { currentCycle: maxCycle, activeInnings: 2 };
    }
    return { currentCycle: maxCycle + 1, activeInnings: 1 };
  }

  return { currentCycle: maxCycle, activeInnings: Number(latest.innings) };
}

async function createPrediction({ userId, matchId, innings, over, bucket }) {
  if (!Number.isInteger(innings) || (innings !== 1 && innings !== 2)) {
    throw createHttpError(400, 'innings must be 1 or 2');
  }
  if (!Number.isInteger(over) || over < 0 || over >= MAX_OVERS_PER_INNINGS) {
    throw createHttpError(400, 'over must be an integer between 0 and 19');
  }
  if (!VALID_BUCKETS.includes(bucket)) {
    throw createHttpError(400, 'bucket must be one of: 0-5, 6-10, 11+');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the match row so concurrent ball inserts cannot start the over mid-check.
    const matchRes = await client.query(
      'SELECT id FROM matches WHERE id = $1 FOR UPDATE',
      [matchId]
    );
    if (matchRes.rows.length === 0) {
      throw createHttpError(404, 'Match not found');
    }

    const { currentCycle, activeInnings } = await getActiveCycleAndInnings(client, matchId);
    if (innings < activeInnings) {
      throw createHttpError(409, 'Predictions are locked for completed innings');
    }

    // Any recorded delivery for this over (including an opening wide or no-ball) locks predictions.
    const startedRes = await client.query(
      `SELECT 1
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND "over" = $4
       LIMIT 1`,
      [matchId, currentCycle, innings, over]
    );
    if (startedRes.rows.length > 0) {
      throw createHttpError(409, 'Predictions are locked once the over starts');
    }

    let insertedRow;
    try {
      const insertRes = await client.query(
        `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, user_id, match_id, cycle, innings, over, bucket, points, scored, created_at`,
        [userId, matchId, currentCycle, innings, over, bucket]
      );
      insertedRow = insertRes.rows[0];
    } catch (err) {
      if (err.code === '23505') {
        throw createHttpError(409, 'Prediction already submitted for this over');
      }
      throw err;
    }

    await client.query('COMMIT');
    return insertedRow;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getUserPredictions(matchId, userId) {
  const { currentCycle, activeInnings } = await getActiveCycleAndInnings(pool, matchId);

  const predRes = await pool.query(
    `SELECT p.id, p.match_id, p.cycle, p.innings, p.over, p.bucket,
            p.points, p.scored, p.created_at,
            EXISTS (
              SELECT 1 FROM balls b
              WHERE b.match_id = p.match_id
                AND b.cycle = p.cycle
                AND b.innings = p.innings
                AND b."over" = p.over
            ) AS over_started
     FROM predictions p
     WHERE p.match_id = $1 AND p.user_id = $2
     ORDER BY p.cycle DESC, p.innings ASC, p.over ASC`,
    [matchId, userId]
  );

  return predRes.rows.map((row) => {
    let status = 'pending';
    if (row.scored) {
      status = 'scored';
    } else if (
      row.cycle < currentCycle ||
      (row.cycle === currentCycle && row.innings < activeInnings) ||
      row.over_started
    ) {
      status = 'locked';
    }

    return {
      id: row.id,
      match_id: row.match_id,
      cycle: row.cycle,
      innings: row.innings,
      over: row.over,
      bucket: row.bucket,
      points: row.points,
      scored: row.scored,
      status,
      created_at: row.created_at,
    };
  });
}

async function getLeaderboard(matchId, client = pool) {
  // Never select email or password_hash; only public display fields are returned.
  const res = await client.query(
    `SELECT u.id AS user_id,
            u.name,
            COALESCE(SUM(p.points), 0)::int AS total_points,
            COUNT(*) FILTER (WHERE p.scored = TRUE AND p.points = 10)::int AS correct_predictions,
            COUNT(*) FILTER (WHERE p.scored = TRUE)::int AS total_scored_predictions
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.scored = TRUE
     GROUP BY u.id, u.name`,
    [matchId]
  );

  const entries = res.rows.map((row) => ({
    userId: row.user_id,
    name: row.name,
    totalPoints: row.total_points,
    correctPredictions: row.correct_predictions,
    totalScoredPredictions: row.total_scored_predictions,
  }));

  return sortLeaderboard(entries);
}

async function runScorePendingOversOnce(matchId) {
  const client = await pool.connect();
  let scoredCount = 0;

  try {
    await client.query('BEGIN');

    // Lock unscored predictions so concurrent scoring calls never award points twice.
    const unscoredRes = await client.query(
      `SELECT id, user_id, cycle, innings, over, bucket
       FROM predictions
       WHERE match_id = $1 AND scored = FALSE
       FOR UPDATE`,
      [matchId]
    );

    if (unscoredRes.rows.length === 0) {
      await client.query('COMMIT');
      return { scoredCount: 0 };
    }

    const cycles = [...new Set(unscoredRes.rows.map((r) => r.cycle))];
    const ballsRes = await client.query(
      `SELECT cycle, innings, "over", runs, extra_type, extra_runs, is_legal, is_wicket
       FROM balls
       WHERE match_id = $1 AND cycle = ANY($2::int[])
       ORDER BY seq ASC`,
      [matchId, cycles]
    );

    const maxCycleRes = await client.query(
      'SELECT COALESCE(MAX(cycle), 1)::int AS max_cycle FROM balls WHERE match_id = $1',
      [matchId]
    );
    const maxBallCycle = maxCycleRes.rows[0].max_cycle;

    const ballsByOver = new Map();
    const inningsStats = new Map();

    for (const ball of ballsRes.rows) {
      const overKey = `${ball.cycle}:${ball.innings}:${ball.over}`;
      let list = ballsByOver.get(overKey);
      if (!list) {
        list = [];
        ballsByOver.set(overKey, list);
      }
      list.push(ball);

      const innKey = `${ball.cycle}:${ball.innings}`;
      let stats = inningsStats.get(innKey);
      if (!stats) {
        stats = { legalBalls: 0, wickets: 0, totalRuns: 0 };
        inningsStats.set(innKey, stats);
      }
      stats.totalRuns += Number(ball.runs || 0) + Number(ball.extra_runs || 0);
      const isIllegalExtra = ball.extra_type === 'wide' || ball.extra_type === 'noball';
      if (ball.is_legal !== false && !isIllegalExtra) {
        stats.legalBalls += 1;
      }
      if (ball.is_wicket) {
        stats.wickets += 1;
      }
    }

    for (const pred of unscoredRes.rows) {
      const overKey = `${pred.cycle}:${pred.innings}:${pred.over}`;
      const overBalls = ballsByOver.get(overKey) || [];
      const { totalRuns, isComplete } = evaluateOverBalls(overBalls);

      let finalPoints = null;
      if (isComplete) {
        finalPoints = computePredictionPoints(pred.bucket, totalRuns);
      } else {
        const innStats = inningsStats.get(`${pred.cycle}:${pred.innings}`);
        const inn1Stats = inningsStats.get(`${pred.cycle}:1`);
        const chaseTarget = Number(pred.innings) === 2 && inn1Stats ? inn1Stats.totalRuns + 1 : null;
        const chaseCompleted =
          chaseTarget !== null && innStats && innStats.totalRuns >= chaseTarget;
        const nextInnStarted = inningsStats.has(`${pred.cycle}:${pred.innings + 1}`);
        const laterCycleStarted = maxBallCycle > pred.cycle;
        const inningsEnded =
          (innStats &&
            (innStats.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS ||
              innStats.wickets >= MAX_WICKETS_PER_INNINGS)) ||
          chaseCompleted ||
          nextInnStarted ||
          laterCycleStarted;

        // Explicit unfinished-over rule: if an innings ends before 6 legal balls are bowled
        // in the predicted over, void the prediction with 0 points so it never stays stuck pending.
        if (inningsEnded) {
          finalPoints = 0;
        }
      }

      if (finalPoints !== null) {
        const updRes = await client.query(
          `UPDATE predictions
           SET points = $1, scored = TRUE
           WHERE id = $2 AND scored = FALSE`,
          [finalPoints, pred.id]
        );
        scoredCount += updRes.rowCount;
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (scoredCount > 0) {
    const leaderboard = await getLeaderboard(matchId);
    ballEvents.emit('leaderboard', { matchId, leaderboard });
  }

  return { scoredCount };
}

async function scorePendingOvers(matchId) {
  if (scoringInFlight.has(matchId)) {
    rescoreQueued.add(matchId);
    return scoringInFlight.get(matchId);
  }

  const run = (async () => {
    let totalScored = 0;
    do {
      rescoreQueued.delete(matchId);
      const { scoredCount } = await runScorePendingOversOnce(matchId);
      totalScored += scoredCount;
    } while (rescoreQueued.has(matchId));
    return { scoredCount: totalScored };
  })();

  scoringInFlight.set(matchId, run);
  try {
    return await run;
  } finally {
    scoringInFlight.delete(matchId);
  }
}

// Schedule automatic scoring asynchronously so WebSocket ball broadcasts are never delayed.
ballEvents.on('ball', (ball) => {
  setImmediate(() => {
    scorePendingOvers(ball.match_id).catch((err) => {
      console.error(`Auto-scoring error for match "${ball.match_id}":`, err.message);
    });
  });
});

module.exports = {
  VALID_BUCKETS,
  getBucketForRuns,
  computePredictionPoints,
  evaluateOverBalls,
  sortLeaderboard,
  createPrediction,
  getUserPredictions,
  getLeaderboard,
  scorePendingOvers,
};

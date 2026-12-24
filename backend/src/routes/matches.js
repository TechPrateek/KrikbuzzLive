const express = require('express');
const pool = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { computeScorecard } = require('../services/scorecard');
const { insertSimulatedBalls, touchSimulator } = require('../services/simulator');
const {
  createPrediction,
  getUserPredictions,
  getLeaderboard,
} = require('../services/predictions');
const { sendChatMessage, getRecentChatMessages } = require('../services/chat');
const { askMatchQuestion } = require('../services/askMatch');
const { getInningsSummaries } = require('../services/inningsSummary');
const {
  getVapidConfig,
  getSubscriptionStatus,
  saveSubscription,
  removeSubscription,
} = require('../services/pushNotifications');

const router = express.Router();

// Wake and extend the demo simulator idle window on match read requests.
function touchDemoSimulator(req, res, next) {
  touchSimulator('demo');
  next();
}

async function findMatchById(matchId) {
  const result = await pool.query(
    'SELECT id, team_a, team_b, status, created_at FROM matches WHERE id = $1',
    [matchId]
  );
  return result.rows[0] || null;
}

const REST_REPLAY_BATCH_SIZE = 1000;
const MAX_EXPLICIT_LIMIT = 5000;

async function fetchCurrentCycleBalls(matchId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const cycleRes = await client.query(
      'SELECT COALESCE(MAX(cycle), 1)::int AS current_cycle FROM balls WHERE match_id = $1',
      [matchId]
    );
    const currentCycle = cycleRes.rows[0].current_cycle;

    const ballsRes = await client.query(
      `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
              batter, bowler, runs, extra_type, extra_runs,
              is_wicket, is_legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, currentCycle]
    );

    await client.query('COMMIT');
    return ballsRes.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function fetchBallsSince(matchId, since, maxRows = null) {
  const all = [];
  let cursorSeq = since;

  while (true) {
    const remaining = maxRows === null ? REST_REPLAY_BATCH_SIZE : Math.min(REST_REPLAY_BATCH_SIZE, maxRows - all.length);
    if (remaining <= 0) {
      break;
    }

    const batchRes = await pool.query(
      `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
              batter, bowler, runs, extra_type, extra_runs,
              is_wicket, is_legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [matchId, cursorSeq, remaining]
    );

    const rows = batchRes.rows;
    all.push(...rows);

    if (rows.length < remaining) {
      break;
    }
    cursorSeq = rows[rows.length - 1].seq;
  }

  return all;
}

router.get('/', touchDemoSimulator, async (req, res, next) => {
  try {
    const matchesRes = await pool.query(
      'SELECT id, team_a, team_b, status FROM matches ORDER BY created_at ASC'
    );

    const matches = await Promise.all(
      matchesRes.rows.map(async (match) => {
        const cycleBalls = await fetchCurrentCycleBalls(match.id);
        const hasInnings2 = cycleBalls.some((b) => b.innings === 2);
        const currentInnings = hasInnings2 ? 2 : 1;

        return {
          id: match.id,
          team_a: match.team_a,
          team_b: match.team_b,
          status: match.status,
          scorecard: computeScorecard(cycleBalls, currentInnings),
        };
      })
    );

    return res.json({ matches });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/balls', touchDemoSimulator, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    // If `last` is given it wins over `since` and returns the most recent N balls in ascending seq order.
    if (req.query.last !== undefined) {
      if (typeof req.query.last !== 'string' || !/^\d+$/.test(req.query.last.trim())) {
        return res.status(400).json({ error: 'Invalid last parameter' });
      }
      const last = Number(req.query.last.trim());
      if (last < 1 || last > 200) {
        return res.status(400).json({ error: 'last must be between 1 and 200' });
      }

      const lastRes = await pool.query(
        `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
                batter, bowler, runs, extra_type, extra_runs,
                is_wicket, is_legal, commentary, created_at
         FROM (
           SELECT seq, match_id, cycle, innings, "over", ball_in_over,
                  batter, bowler, runs, extra_type, extra_runs,
                  is_wicket, is_legal, commentary, created_at
           FROM balls
           WHERE match_id = $1
           ORDER BY seq DESC
           LIMIT $2
         ) AS recent
         ORDER BY seq ASC`,
        [match.id, last]
      );

      return res.json({ balls: lastRes.rows });
    }

    let since = 0;
    if (req.query.since !== undefined) {
      if (typeof req.query.since !== 'string' || !/^\d+$/.test(req.query.since.trim())) {
        return res.status(400).json({ error: 'Invalid since parameter' });
      }
      since = Number(req.query.since.trim());
    }

    let limit = null;
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string' || !/^\d+$/.test(req.query.limit.trim())) {
        return res.status(400).json({ error: 'Invalid limit parameter' });
      }
      limit = Number(req.query.limit.trim());
      if (limit < 1 || limit > MAX_EXPLICIT_LIMIT) {
        return res.status(400).json({ error: `limit must be between 1 and ${MAX_EXPLICIT_LIMIT}` });
      }
    }

    // Fetch every ball after `since` via indexed batched reads unless ?limit is explicitly supplied.
    const balls = await fetchBallsSince(match.id, since, limit);
    return res.json({ balls });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/scorecard', touchDemoSimulator, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const cycleBalls = await fetchCurrentCycleBalls(match.id);
    const cycle = cycleBalls.length ? Number(cycleBalls[0].cycle || 1) : 1;
    const latestSeq = cycleBalls.length ? Number(cycleBalls[cycleBalls.length - 1].seq) : 0;

    return res.json({
      match: {
        id: match.id,
        team_a: match.team_a,
        team_b: match.team_b,
        status: match.status,
      },
      cycle,
      latestSeq,
      innings: [
        computeScorecard(cycleBalls, 1),
        computeScorecard(cycleBalls, 2),
      ],
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/simulate', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const rawCount = req.body ? req.body.count : undefined;
    const count = rawCount === undefined ? 6 : rawCount;

    if (!Number.isInteger(count) || count < 1 || count > 60) {
      return res.status(400).json({ error: 'count must be an integer between 1 and 60' });
    }

    const inserted = await insertSimulatedBalls(match.id, count);
    const lastSeq = inserted[inserted.length - 1].seq;

    return res.json({ added: inserted.length, lastSeq });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/predictions', requireAuth, async (req, res, next) => {
  try {
    const { innings, over, bucket } = req.body || {};
    const prediction = await createPrediction({
      userId: req.user.id,
      matchId: req.params.id,
      innings,
      over,
      bucket,
    });
    return res.status(201).json({ prediction });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.get('/:id/predictions/mine', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const predictions = await getUserPredictions(match.id, req.user.id);
    return res.json({ predictions });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/leaderboard', async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const leaderboard = await getLeaderboard(match.id);
    return res.json({ leaderboard });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/chat', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const message = await sendChatMessage({
      matchId: match.id,
      user: req.user,
      text: req.body ? req.body.text : undefined,
    });
    return res.status(201).json({ message });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.get('/:id/chat', async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    let last = 50;
    if (req.query.last !== undefined) {
      if (typeof req.query.last !== 'string' || !/^\d+$/.test(req.query.last.trim())) {
        return res.status(400).json({ error: 'Invalid last parameter' });
      }
      last = Number(req.query.last.trim());
      if (last < 1 || last > 200) {
        return res.status(400).json({ error: 'last must be between 1 and 200' });
      }
    }

    const messages = await getRecentChatMessages(match.id, last);
    return res.json({ messages });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/ask', async (req, res, next) => {
  try {
    const clientKey = req.ip || 'anonymous';
    const result = await askMatchQuestion({
      matchId: req.params.id,
      question: req.body ? req.body.question : undefined,
      clientKey,
    });
    return res.json({ answer: result.answer });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.get('/:id/innings-summaries', async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    let cycle = null;
    if (req.query.cycle !== undefined) {
      if (typeof req.query.cycle !== 'string' || !/^[1-9]\d*$/.test(req.query.cycle.trim())) {
        return res.status(400).json({ error: 'Invalid cycle parameter' });
      }
      cycle = Number(req.query.cycle.trim());
    }

    let limit = 6;
    if (req.query.limit !== undefined) {
      if (typeof req.query.limit !== 'string' || !/^\d+$/.test(req.query.limit.trim())) {
        return res.status(400).json({ error: 'Invalid limit parameter' });
      }
      limit = Number(req.query.limit.trim());
      if (limit < 1 || limit > 20) {
        return res.status(400).json({ error: 'limit must be between 1 and 20' });
      }
    }

    const cycleRes = await pool.query(
      'SELECT COALESCE(MAX(cycle), 1)::int AS current_cycle FROM balls WHERE match_id = $1',
      [match.id]
    );
    const currentCycle = cycleRes.rows[0].current_cycle;

    const summaries = await getInningsSummaries(match.id, { cycle, limit });
    return res.json({
      match: {
        id: match.id,
        team_a: match.team_a,
        team_b: match.team_b,
        status: match.status,
      },
      currentCycle,
      latest: summaries[0] || null,
      summaries,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/push/vapid-public-key', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const cfg = getVapidConfig();
    return res.json({
      enabled: cfg.configured,
      publicKey: cfg.publicKey,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/push/status', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint : null;
    const status = await getSubscriptionStatus({
      userId: req.user.id,
      matchId: match.id,
      endpoint,
    });
    return res.json(status);
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/push/subscribe', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const subscription = req.body ? req.body.subscription : null;
    const saved = await saveSubscription({
      userId: req.user.id,
      matchId: match.id,
      subscription,
    });
    return res.status(201).json(saved);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.delete('/:id/push/subscribe', requireAuth, async (req, res, next) => {
  try {
    const match = await findMatchById(req.params.id);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    const endpoint = req.body && typeof req.body.endpoint === 'string' ? req.body.endpoint : null;
    const removed = await removeSubscription({
      userId: req.user.id,
      matchId: match.id,
      endpoint,
    });
    return res.json(removed);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;

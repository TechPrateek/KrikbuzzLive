process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6h-chase-completion-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/db');
const { runMigration } = require('../scripts/migrate');
const {
  nextBall,
  insertSimulatedBalls,
  stopAllSimulators,
} = require('../src/services/simulator');
const {
  ensureInningsSummary,
  resetInningsSummaryQueue,
} = require('../src/services/inningsSummary');
const { createPrediction, scorePendingOvers } = require('../src/services/predictions');

const TEST_MATCH_ID = 'chase-fix-test';

async function insertBallRow(b) {
  await pool.query(
    `INSERT INTO balls (
       match_id, seq, cycle, innings, "over", ball_in_over,
       batter, bowler, runs, extra_type, extra_runs, is_wicket, is_legal, commentary
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NULL)`,
    [
      b.match_id || TEST_MATCH_ID,
      b.seq,
      b.cycle,
      b.innings,
      b.over,
      b.ball_in_over,
      b.batter || 'Rohit Sharma',
      b.bowler || 'Mitchell Starc',
      b.runs,
      b.extra_type || null,
      b.extra_runs || 0,
      Boolean(b.is_wicket),
      b.is_legal !== false,
    ]
  );
}

describe('Phase 6H Section 0: simulator chase completion consistency', () => {
  const originalEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    COMMENTARY_ENABLED: process.env.COMMENTARY_ENABLED,
  };
  let testUserId;

  before(async () => {
    await runMigration(pool);
    const userRes = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ('chase-tester@krikbuzz.test', 'hash', 'Chase Tester', 'fan')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`
    );
    testUserId = userRes.rows[0].id;
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetInningsSummaryQueue();
    process.env.AI_ENABLED = 'false';
    process.env.COMMENTARY_ENABLED = 'false';

    await pool.query('DELETE FROM predictions WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM innings_summaries WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM balls WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]);
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ($1, 'India', 'Australia', 'live')`,
      [TEST_MATCH_ID]
    );
  });

  afterEach(() => {
    stopAllSimulators();
    resetInningsSummaryQueue();
    if (originalEnv.AI_ENABLED === undefined) delete process.env.AI_ENABLED;
    else process.env.AI_ENABLED = originalEnv.AI_ENABLED;
    if (originalEnv.COMMENTARY_ENABLED === undefined) delete process.env.COMMENTARY_ENABLED;
    else process.env.COMMENTARY_ENABLED = originalEnv.COMMENTARY_ENABLED;
  });

  after(async () => {
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]).catch(() => {});
    await pool.query('DELETE FROM users WHERE email = $1', ['chase-tester@krikbuzz.test']).catch(() => {});
    await pool.end();
  });

  it('ends innings 2 immediately on winning delivery and rolls over to next cycle with monotonic seq', () => {
    const originalRandom = Math.random;
    // Force a scoring delivery (4 runs: 0.06 <= roll < 0.88, specifically 0.80 -> 4 runs).
    Math.random = () => 0.8;
    try {
      const result = nextBall({
        matchId: TEST_MATCH_ID,
        seq: 130,
        cycle: 3,
        innings: 2,
        legalBalls: 10,
        wickets: 2,
        runs: 148,
        target: 150,
      });

      assert.equal(result.ball.seq, 131);
      assert.equal(result.ball.cycle, 3);
      assert.equal(result.ball.innings, 2);
      assert.equal(result.ball.runs, 4);
      assert.equal(result.inningsEnded, 2);
      assert.equal(result.nextState.cycle, 4);
      assert.equal(result.nextState.innings, 1);
      assert.equal(result.nextState.runs, 0);
      assert.equal(result.nextState.target, null);
      assert.equal(result.nextState.legalBalls, 0);
      assert.equal(result.nextState.wickets, 0);
    } finally {
      Math.random = originalRandom;
    }
  });

  it('persists winning delivery, starts next cycle on next tick after restart, and keeps summary + predictions consistent', async () => {
    // Seed cycle 1 innings 1 all-out with 5 runs -> target is 6.
    for (let i = 0; i < 10; i += 1) {
      await insertBallRow({
        seq: i + 1,
        cycle: 1,
        innings: 1,
        over: Math.floor(i / 6),
        ball_in_over: (i % 6) + 1,
        runs: i === 0 ? 5 : 0,
        is_wicket: true,
        is_legal: true,
      });
    }

    // Submit a prediction on innings 2 over 0 BEFORE over starts (will remain unfinished when chase wins).
    const pred = await createPrediction({
      userId: testUserId,
      matchId: TEST_MATCH_ID,
      innings: 2,
      over: 0,
      bucket: '6-10',
    });
    assert.equal(pred.cycle, 1);

    // Insert winning chase ball (6 runs on 0.1 -> total 6 >= target 6, match over in 1 legal ball).
    await insertBallRow({
      seq: 11,
      cycle: 1,
      innings: 2,
      over: 0,
      ball_in_over: 1,
      runs: 6,
      is_wicket: false,
      is_legal: true,
    });

    // Next simulated delivery must start cycle 2 innings 1 at seq 12 (never continue cycle 1 innings 2).
    const inserted = await insertSimulatedBalls(TEST_MATCH_ID, 1);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].seq, 12);
    assert.equal(inserted[0].cycle, 2);
    assert.equal(inserted[0].innings, 1);

    // Completed chase summary reflects exact final score 6/0 and 10-wicket win.
    const sumRes = await ensureInningsSummary(TEST_MATCH_ID, 1, 2, { emitEvent: false });
    assert.equal(sumRes.created, true);
    assert.equal(sumRes.summary.runs, 6);
    assert.equal(sumRes.summary.wickets, 0);
    assert.equal(sumRes.summary.target, 6);
    assert.match(sumRes.summary.result_text, /Australia won by 10 wickets/i);

    // Unfinished chase over prediction is safely closed with 0 points (never stuck pending).
    await scorePendingOvers(TEST_MATCH_ID);
    const predRow = await pool.query('SELECT scored, points FROM predictions WHERE id = $1', [pred.id]);
    assert.equal(predRow.rows[0].scored, true);
    assert.equal(predRow.rows[0].points, 0);
  });
});

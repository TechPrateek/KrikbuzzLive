process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase4a-integration-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const { attachWebSocketHub } = require('../src/ws/hub');
const { insertSimulatedBalls, stopAllSimulators } = require('../src/services/simulator');
const { scorePendingOvers } = require('../src/services/predictions');
const { resetChatRateLimits } = require('../src/services/chat');
const { setAiTestHandler } = require('../src/services/ai');
const { waitForCommentaryIdle, resetCommentaryQueue } = require('../src/services/commentary');

describe('Phase 4A integration (isolated test Postgres + HTTP + WebSocket)', () => {
  let server;
  let baseUrl;
  let wsBaseUrl;
  let fan1Token;
  let fan2Token;
  let fan1Id;
  let fan2Id;

  async function api(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  async function insertBallRow(fields) {
    const maxRes = await pool.query(
      'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM balls WHERE match_id = $1',
      ['demo']
    );
    const seq = maxRes.rows[0].max_seq + 1;
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, "over", ball_in_over,
         batter, bowler, runs, extra_type, extra_runs, is_wicket, is_legal
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        'demo',
        seq,
        fields.cycle || 1,
        fields.innings || 1,
        fields.over,
        fields.ball_in_over || 1,
        fields.batter || 'Rohit Sharma',
        fields.bowler || 'Mitchell Starc',
        fields.runs || 0,
        fields.extra_type || null,
        fields.extra_runs || 0,
        Boolean(fields.is_wicket),
        fields.is_legal !== false,
      ]
    );
    return seq;
  }

  before(async () => {
    const dbUrl = process.env.DATABASE_URL || '';
    assert.ok(
      dbUrl.includes('127.0.0.1') || dbUrl.includes('localhost') || process.env.TEST_DATABASE_URL,
      'Refusing to run integration tests against non-isolated database'
    );

    // Run migration twice to prove idempotency.
    await runMigration(pool);
    await runMigration(pool);

    server = http.createServer(app);
    attachWebSocketHub(server);
    await new Promise((resolve) => {
      server.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    await waitForCommentaryIdle();
    resetChatRateLimits();
    setAiTestHandler(async ({ jsonMode }) => {
      if (jsonMode) {
        return JSON.stringify({ allowed: true, reason: 'safe' });
      }
      return 'Great cricket delivery!';
    });
    await pool.query('TRUNCATE chat_messages, predictions, balls, matches, users RESTART IDENTITY CASCADE');
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ('demo', 'India', 'Australia', 'live')`
    );

    const s1 = await api('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: 'fan1@test.local', password: 'Password123', name: 'Aarav' }),
    });
    const s2 = await api('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email: 'fan2@test.local', password: 'Password123', name: 'Zoya' }),
    });
    fan1Token = s1.body.token;
    fan1Id = s1.body.user.id;
    fan2Token = s2.body.token;
    fan2Id = s2.body.user.id;
  });

  after(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    await waitForCommentaryIdle();
    setAiTestHandler(null);
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  it('supports valid prediction, rejects invalid bucket and duplicate prediction', async () => {
    const valid = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    assert.equal(valid.status, 201);
    assert.equal(valid.body.prediction.bucket, '6-10');
    assert.equal(valid.body.prediction.scored, false);

    const invalid = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '99+' }),
    });
    assert.equal(invalid.status, 400);

    const dup = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
    });
    assert.equal(dup.status, 409);

    const mine = await api('/api/matches/demo/predictions/mine', {
      headers: { Authorization: `Bearer ${fan1Token}` },
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.predictions.length, 1);
    assert.equal(mine.body.predictions[0].status, 'pending');
  });

  it('locks predictions as soon as an over starts, including an opening wide or noball', async () => {
    // Opening delivery of over 0 is an illegal wide (0 legal balls, yet over 0 has started).
    await insertBallRow({ innings: 1, over: 0, ball_in_over: 1, extra_type: 'wide', extra_runs: 1, is_legal: false });

    const lockedWide = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
    });
    assert.equal(lockedWide.status, 409);

    // Over 1 has not started yet -> allowed.
    const nextOver = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(nextOver.status, 201);

    // Opening legal ball of over 1 starts over 1 -> fan2 is locked out.
    await insertBallRow({ innings: 1, over: 1, ball_in_over: 1, runs: 1, is_legal: true });
    const lockedLegal = await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(lockedLegal.status, 409);
  });

  it('handles concurrent prediction submission and over-start without race slips', async () => {
    // Race 1 prediction for over 0 against inserting the opening ball of over 0.
    const [predResult, simResult] = await Promise.all([
      api('/api/matches/demo/predictions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fan1Token}` },
        body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
      }),
      insertSimulatedBalls('demo', 1),
    ]);

    assert.equal(simResult.length, 1);
    assert.equal(simResult[0].over, 0);

    // Because both lock the match row FOR UPDATE:
    // - Either prediction committed BEFORE ball 1 (status 201, created_at <= ball created_at),
    // - Or ball 1 committed first and prediction returned 409 (0 rows inserted).
    assert.ok([201, 409].includes(predResult.status));
    if (predResult.status === 409) {
      const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM predictions');
      assert.equal(countRes.rows[0].cnt, 0);
    }
  });

  it('scores predictions accurately, handles wides/noballs, is idempotent, recovers on restart, and broadcasts leaderboard', async () => {
    // Connect WebSocket listener to observe leaderboard broadcast.
    const wsMessages = [];
    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    // fan1 predicts '6-10' (will be exact 10 pts), fan2 predicts '11+' (will be adjacent 3 pts) for over 0.
    await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '11+' }),
    });

    // Also add a wrong prediction for over 1 ('11+' when over 1 scores 2 runs -> 0 pts).
    await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '11+' }),
    });

    // Over 0: 1 wide (1 run, illegal) + 1 noball (1 run, illegal) + 6 legal balls (6 runs) = 8 total runs ('6-10').
    await insertBallRow({ over: 0, ball_in_over: 1, extra_type: 'wide', extra_runs: 1, is_legal: false });
    await insertBallRow({ over: 0, ball_in_over: 1, extra_type: 'noball', extra_runs: 1, is_legal: false });
    for (let i = 1; i <= 5; i += 1) {
      await insertBallRow({ over: 0, ball_in_over: i, runs: 1, is_legal: true });
    }
    // After 5 legal balls, scoring must NOT mark over 0 complete yet.
    const before6th = await scorePendingOvers('demo');
    assert.equal(before6th.scoredCount, 0);

    // 6th legal ball (1 run -> total 8 runs).
    await insertBallRow({ over: 0, ball_in_over: 6, runs: 1, is_legal: true });

    // Simulate restart recovery call: scores over 0 once.
    const firstScore = await scorePendingOvers('demo');
    assert.equal(firstScore.scoredCount, 2);

    // Idempotency check: calling scorePendingOvers again must score 0 and never award twice.
    const secondScore = await scorePendingOvers('demo');
    assert.equal(secondScore.scoredCount, 0);

    // Wait briefly for WebSocket leaderboard broadcast.
    await new Promise((r) => setTimeout(r, 100));
    const lbEvent = wsMessages.find((m) => m.type === 'leaderboard');
    assert.ok(lbEvent, 'Expected WebSocket leaderboard event');
    assert.equal(lbEvent.matchId, 'demo');
    assert.equal(lbEvent.leaderboard.length, 2);
    assert.equal(lbEvent.leaderboard[0].userId, fan1Id);
    assert.equal(lbEvent.leaderboard[0].totalPoints, 10);
    assert.equal(lbEvent.leaderboard[1].userId, fan2Id);
    assert.equal(lbEvent.leaderboard[1].totalPoints, 3);

    // Complete over 1 with 2 runs -> fan2 gets 0 pts (total remains 3, totalScoredPredictions becomes 2).
    for (let i = 1; i <= 6; i += 1) {
      await insertBallRow({ over: 1, ball_in_over: i, runs: i === 1 ? 2 : 0, is_legal: true });
    }
    const over1Score = await scorePendingOvers('demo');
    assert.equal(over1Score.scoredCount, 1);

    const lbRes = await api('/api/matches/demo/leaderboard');
    assert.equal(lbRes.status, 200);
    assert.deepEqual(lbRes.body.leaderboard, [
      {
        rank: 1,
        userId: fan1Id,
        name: 'Aarav',
        totalPoints: 10,
        correctPredictions: 1,
        totalScoredPredictions: 1,
      },
      {
        rank: 2,
        userId: fan2Id,
        name: 'Zoya',
        totalPoints: 3,
        correctPredictions: 0,
        totalScoredPredictions: 2,
      },
    ]);
    // Ensure sensitive user fields are never exposed.
    assert.equal('email' in lbRes.body.leaderboard[0], false);
    assert.equal('password_hash' in lbRes.body.leaderboard[0], false);

    ws.close();
  });

  it('voids unfinished overs with 0 points when an innings ends mid-over', async () => {
    await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });

    // 10 wickets fall across 10 legal balls (over 0 completes, or end innings in over 1).
    // Here let's take 10 wickets inside 2 overs where over 0 only had 4 legal balls before switching, OR
    // take 6 wickets in over 0 (6 legal) and 4 wickets in over 1 (4 legal -> unfinished!).
    await api('/api/matches/demo/predictions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });

    for (let i = 1; i <= 6; i += 1) {
      await insertBallRow({ over: 0, ball_in_over: i, runs: 1, is_wicket: true, is_legal: true });
    }
    for (let i = 1; i <= 4; i += 1) {
      await insertBallRow({ over: 1, ball_in_over: i, runs: 2, is_wicket: true, is_legal: true });
    }

    const scored = await scorePendingOvers('demo');
    assert.equal(scored.scoredCount, 2);

    const mineFan2 = await api('/api/matches/demo/predictions/mine', {
      headers: { Authorization: `Bearer ${fan2Token}` },
    });
    assert.equal(mineFan2.body.predictions[0].points, 0);
    assert.equal(mineFan2.body.predictions[0].status, 'scored');
  });

  it('enforces chat auth, validation, moderation, rate limit, persistence, and WebSocket broadcast', async () => {
    const wsMessages = [];
    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    // Unauthenticated rejected
    const unauth = await api('/api/matches/demo/chat', {
      method: 'POST',
      body: JSON.stringify({ text: 'Hello' }),
    });
    assert.equal(unauth.status, 401);

    // Empty and over-300 rejected
    const empty = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(empty.status, 400);

    const tooLong = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ text: 'a'.repeat(301) }),
    });
    assert.equal(tooLong.status, 400);

    // Abusive keyword rejected with 422 (counts as attempt #1)
    const abusive = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ text: 'What an idiot umpire' }),
    });
    assert.equal(abusive.status, 422);

    // Attempts #2..#5 succeed
    for (let i = 1; i <= 4; i += 1) {
      const ok = await api('/api/matches/demo/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fan1Token}` },
        body: JSON.stringify({ text: `Cheer ${i}!` }),
      });
      assert.equal(ok.status, 201);
      assert.equal(ok.body.message.user_name, 'Aarav');
    }

    // Attempt #6 within 10s rate-limited with 429
    const limited = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan1Token}` },
      body: JSON.stringify({ text: 'Cheer 5!' }),
    });
    assert.equal(limited.status, 429);

    // GET chat history returns only the 4 accepted messages in chronological order
    const hist = await api('/api/matches/demo/chat?last=50');
    assert.equal(hist.status, 200);
    assert.deepEqual(
      hist.body.messages.map((m) => m.text),
      ['Cheer 1!', 'Cheer 2!', 'Cheer 3!', 'Cheer 4!']
    );
    assert.equal('email' in hist.body.messages[0], false);

    // Verify WebSocket broadcast of type "chat"
    await new Promise((r) => setTimeout(r, 100));
    const chatEvents = wsMessages.filter((m) => m.type === 'chat');
    assert.equal(chatEvents.length, 4);
    assert.equal(chatEvents[0].text, 'Cheer 1!');
    assert.equal(chatEvents[0].user_name, 'Aarav');

    // Verify AI-blocked (422) and AI-unavailable (503) messages never enter DB
    resetChatRateLimits();
    setAiTestHandler(async () => JSON.stringify({ allowed: false, reason: 'disguised abuse' }));
    const aiBlocked = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ text: 'You are tr4sh!' }),
    });
    assert.equal(aiBlocked.status, 422);

    setAiTestHandler(async () => {
      throw new Error('provider down');
    });
    const aiDown = await api('/api/matches/demo/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fan2Token}` },
      body: JSON.stringify({ text: 'Go India!' }),
    });
    assert.equal(aiDown.status, 503);

    const dbChatCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM chat_messages');
    assert.equal(dbChatCount.rows[0].cnt, 4);

    ws.close();
  });
});

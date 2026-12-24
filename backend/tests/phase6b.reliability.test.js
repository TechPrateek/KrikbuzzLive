process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6b-reliability-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const { attachWebSocketHub } = require('../src/ws/hub');
const { getMatchFacts } = require('../src/services/matchFacts');
const { insertSimulatedBalls, stopAllSimulators } = require('../src/services/simulator');

async function seedBulkBalls(count, cycle = 1) {
  await pool.query(
    `INSERT INTO balls (
       match_id, seq, cycle, innings, "over", ball_in_over,
       batter, bowler, runs, extra_type, extra_runs, is_wicket, is_legal, commentary
     )
     SELECT
       'demo',
       gs,
       $2,
       1,
       (gs - 1) / 6,
       ((gs - 1) % 6) + 1,
       'Rohit Sharma',
       'Mitchell Starc',
       1,
       NULL,
       0,
       FALSE,
       TRUE,
       NULL
     FROM generate_series(1, $1) AS gs`,
    [count, cycle]
  );
}

describe('Phase 6B reliability, unlimited replay, snapshot consistency, and security', () => {
  let server;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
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
    process.env.COMMENTARY_ENABLED = 'false';
    await pool.query(
      'TRUNCATE chat_messages, predictions, balls, matches, users, ai_daily_quota, ai_commentary_cache RESTART IDENTITY CASCADE'
    );
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ('demo', 'India', 'Australia', 'live')`
    );
  });

  after(async () => {
    stopAllSimulators();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  it('replays > 1000 missed balls cleanly via REST GET /api/matches/:id/balls?since=0', async () => {
    await seedBulkBalls(1250);

    const allRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=0`);
    assert.equal(allRes.status, 200);
    const { balls } = await allRes.json();
    assert.equal(balls.length, 1250);
    assert.equal(balls[0].seq, 1);
    assert.equal(balls[1249].seq, 1250);

    const emptyRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=1250`);
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(await emptyRes.json(), { balls: [] });

    const badRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=abc`);
    assert.equal(badRes.status, 400);

    const missingRes = await fetch(`${baseUrl}/api/matches/nope/balls?since=0`);
    assert.equal(missingRes.status, 404);
  });

  it('replays > 5000 missed balls via paginated WS batches plus live buffered balls without gaps or duplicates', async () => {
    await seedBulkBalls(5200);

    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    const receivedSeqs = [];
    let helloSeen = false;

    const donePromise = new Promise((resolve, reject) => {
      ws.on('message', async (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'hello') {
          helloSeen = true;
          // Trigger 2 live balls while paginated DB replay is running.
          await insertSimulatedBalls('demo', 2);
          return;
        }
        if (msg.type === 'ball') {
          receivedSeqs.push(msg.seq);
          if (receivedSeqs.length === 5202) {
            resolve();
          }
        }
      });
      ws.on('error', reject);
    });

    await Promise.race([
      donePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for 5202 replayed balls')), 12000)),
    ]);

    assert.equal(helloSeen, true);
    assert.equal(receivedSeqs.length, 5202);
    for (let i = 0; i < 5202; i += 1) {
      assert.equal(receivedSeqs[i], i + 1);
    }
    ws.close();
  });

  it('handles client disconnect cleanly during large replay without crashing', async () => {
    await seedBulkBalls(2500);
    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    let count = 0;

    await new Promise((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ball') {
          count += 1;
          if (count === 50) {
            ws.close();
          }
        }
      });
      ws.on('close', resolve);
      ws.on('error', reject);
    });

    assert.ok(count >= 50 && count < 2500);
  });

  it('keeps matchFacts snapshot isolated under REPEATABLE READ during concurrent cycle inserts', async () => {
    // Seed cycle 1 (3 balls = 6 runs).
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, "over", ball_in_over, batter, bowler, runs, is_legal)
       VALUES
         ('demo', 1, 1, 1, 0, 1, 'Rohit Sharma', 'Mitchell Starc', 2, true),
         ('demo', 2, 1, 1, 0, 2, 'Rohit Sharma', 'Mitchell Starc', 2, true),
         ('demo', 3, 1, 1, 0, 3, 'Rohit Sharma', 'Mitchell Starc', 2, true)`
    );

    const factsPromise = getMatchFacts('demo', pool);
    const concurrentInsert = pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, "over", ball_in_over, batter, bowler, runs, is_legal)
       VALUES ('demo', 4, 2, 1, 0, 1, 'Virat Kohli', 'Pat Cummins', 6, true)`
    );

    const [facts] = await Promise.all([factsPromise, concurrentInsert]);
    // Must cleanly reflect EITHER complete cycle 1 (6 runs, seq 3) OR cycle 2 (6 runs, seq 4), never mixed (12 runs).
    assert.ok(facts.cycle === 1 || facts.cycle === 2);
    if (facts.cycle === 1) {
      assert.equal(facts.latestSeq, 3);
      assert.equal(facts.score.runs, 6);
      assert.equal(facts.score.legalBalls, 3);
    } else {
      assert.equal(facts.latestSeq, 4);
      assert.equal(facts.score.runs, 6);
      assert.equal(facts.score.legalBalls, 1);
    }
  });

  it('enforces signup role lock and admin simulate authorization (401 / 403)', async () => {
    // Unauthenticated simulate -> 401
    const unauth = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    });
    assert.equal(unauth.status, 401);

    // Attempt self-assigning admin role on signup -> always creates 'fan'
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'sec-test@krikbuzz.test',
        password: 'Password123',
        name: 'Sec Test',
        role: 'admin',
      }),
    });
    assert.equal(signupRes.status, 201);
    const signupJson = await signupRes.json();
    assert.equal(signupJson.user.role, 'fan');
    assert.equal('password_hash' in signupJson.user, false);

    // Fan simulate -> 403
    const fanSim = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signupJson.token}`,
      },
      body: JSON.stringify({ count: 1 }),
    });
    assert.equal(fanSim.status, 403);
  });
});

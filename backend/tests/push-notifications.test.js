process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6j-push-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');
const webPush = require('web-push');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const {
  validatePushEndpoint,
  validatePushSubscription,
  sendWicketNotificationsForBall,
  setPushSenderForTest,
  resetPushDedupeState,
} = require('../src/services/pushNotifications');

const TEST_MATCH_ID = 'push-test';
const VALID_P256DH = 'B' + 'A'.repeat(86);
const VALID_AUTH = 'C'.repeat(22);
const FCM_ENDPOINT_1 = 'https://fcm.googleapis.com/fcm/send/sub-one-token';
const FCM_ENDPOINT_2 = 'https://updates.push.services.mozilla.com/wpush/v2/sub-two-token';
const APPLE_ENDPOINT = 'https://web.push.apple.com/sub-three-token';

function makeValidSub(endpoint = FCM_ENDPOINT_1) {
  return {
    endpoint,
    keys: {
      p256dh: VALID_P256DH,
      auth: VALID_AUTH,
    },
  };
}

describe('Phase 6J Web Push wicket notifications', () => {
  const originalEnv = {
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
  };

  let server;
  let baseUrl;
  let userAId;
  let userBId;
  let tokenA;
  let tokenB;

  before(async () => {
    await runMigration(pool);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const uA = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ('push-a@krikbuzz.test', 'hash', 'Push User A', 'fan')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`
    );
    const uB = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ('push-b@krikbuzz.test', 'hash', 'Push User B', 'fan')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`
    );
    userAId = uA.rows[0].id;
    userBId = uB.rows[0].id;
    tokenA = jwt.sign({ userId: userAId, role: 'fan' }, process.env.JWT_SECRET);
    tokenB = jwt.sign({ userId: userBId, role: 'fan' }, process.env.JWT_SECRET);
  });

  const testVapidKeys = webPush.generateVAPIDKeys();

  beforeEach(async () => {
    resetPushDedupeState();
    setPushSenderForTest(null);
    process.env.VAPID_PUBLIC_KEY = testVapidKeys.publicKey;
    process.env.VAPID_PRIVATE_KEY = testVapidKeys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:alerts@krikbuzz.test';

    await pool.query('DELETE FROM push_subscriptions WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM balls WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]);
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ($1, 'India', 'Australia', 'live')`,
      [TEST_MATCH_ID]
    );
  });

  afterEach(() => {
    setPushSenderForTest(null);
    resetPushDedupeState();
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]).catch(() => {});
    await pool
      .query('DELETE FROM users WHERE email = ANY($1::text[])', [
        ['push-a@krikbuzz.test', 'push-b@krikbuzz.test'],
      ])
      .catch(() => {});
    await pool.end();
  });

  it('allows valid HTTPS push service endpoints and rejects SSRF / malicious endpoints', () => {
    assert.equal(validatePushEndpoint(FCM_ENDPOINT_1).valid, true);
    assert.equal(validatePushEndpoint(FCM_ENDPOINT_2).valid, true);
    assert.equal(validatePushEndpoint(APPLE_ENDPOINT).valid, true);
    assert.equal(validatePushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=abc').valid, true);

    const badEndpoints = [
      'http://fcm.googleapis.com/fcm/send/insecure',
      'https://localhost/push',
      'https://127.0.0.1/push',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/internal',
      'https://192.168.1.10/router',
      'https://[::1]/push',
      'https://evil.example.com/steal',
      'https://user:pass@fcm.googleapis.com/fcm/send/token',
      'file:///etc/passwd',
    ];
    for (const bad of badEndpoints) {
      assert.equal(validatePushEndpoint(bad).valid, false, `Expected rejected endpoint: ${bad}`);
    }

    assert.equal(validatePushSubscription({ endpoint: FCM_ENDPOINT_1, keys: { p256dh: 'short', auth: 'x' } }).valid, false);
    assert.equal(validatePushSubscription(makeValidSub()).valid, true);
  });

  it('enforces authentication, never leaks private VAPID key, deduplicates, and protects user ownership', async () => {
    // Unauthenticated requests -> 401
    assert.equal((await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/vapid-public-key`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/status`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscription: makeValidSub() }),
        })
      ).status,
      401
    );

    // Public key endpoint never exposes VAPID_PRIVATE_KEY
    const keyRes = await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/vapid-public-key`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(keyRes.status, 200);
    const keyBody = await keyRes.text();
    assert.ok(!keyBody.includes(testVapidKeys.privateKey));
    const keyJson = JSON.parse(keyBody);
    assert.equal(keyJson.enabled, true);
    assert.equal(keyJson.publicKey, testVapidKeys.publicKey);

    // Malicious SSRF endpoint -> 400
    const badRes = await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ subscription: makeValidSub('https://169.254.169.254/latest/meta-data') }),
    });
    assert.equal(badRes.status, 400);

    // Subscribe twice with same endpoint -> 1 DB row (deduplicated)
    for (let i = 0; i < 2; i += 1) {
      const subRes = await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ subscription: makeValidSub(FCM_ENDPOINT_1) }),
      });
      assert.equal(subRes.status, 201);
    }
    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS cnt FROM push_subscriptions WHERE match_id = $1 AND user_id = $2',
      [TEST_MATCH_ID, userAId]
    );
    assert.equal(countRes.rows[0].cnt, 1);

    // User B cannot delete User A's subscription
    const delByB = await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ endpoint: FCM_ENDPOINT_1 }),
    });
    assert.equal(delByB.status, 200);
    const delByBJson = await delByB.json();
    assert.equal(delByBJson.removed, 0);

    const statusA = await (
      await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/status`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      })
    ).json();
    assert.equal(statusA.subscribed, true);

    // User A removes own subscription cleanly
    const delByA = await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ endpoint: FCM_ENDPOINT_1 }),
    });
    const delByAJson = await delByA.json();
    assert.equal(delByAJson.removed, 1);
  });

  it('sends accurate wicket facts asynchronously, ignores non-wickets, deduplicates, removes 404/410, and survives errors', async () => {
    // Insert 3 subscriptions: 1 healthy, 1 expiring (410), 1 transient error (500)
    await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ subscription: makeValidSub(FCM_ENDPOINT_1) }),
    });
    await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ subscription: makeValidSub(FCM_ENDPOINT_2) }),
    });
    await fetch(`${baseUrl}/api/matches/${TEST_MATCH_ID}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ subscription: makeValidSub(APPLE_ENDPOINT) }),
    });

    // Seed 2 deliveries: ball 1 (4 runs) and ball 2 (wicket)
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, "over", ball_in_over, batter, bowler, runs, extra_type, extra_runs, is_wicket, is_legal)
       VALUES
         ($1, 1, 1, 1, 0, 1, 'Rohit Sharma', 'Mitchell Starc', 4, NULL, 0, FALSE, TRUE),
         ($1, 2, 1, 1, 0, 2, 'Rohit Sharma', 'Mitchell Starc', 0, NULL, 0, TRUE, TRUE)`,
      [TEST_MATCH_ID]
    );

    const delivered = [];
    setPushSenderForTest(async (sub, payloadJson) => {
      if (sub.endpoint === FCM_ENDPOINT_2) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      if (sub.endpoint === APPLE_ENDPOINT) {
        const err = new Error('Temporary failure');
        err.statusCode = 500;
        throw err;
      }
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadJson) });
    });

    // Non-wicket ball triggers 0 notifications
    const nonWicket = await sendWicketNotificationsForBall({
      match_id: TEST_MATCH_ID,
      seq: 1,
      cycle: 1,
      innings: 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      is_wicket: false,
    });
    assert.equal(nonWicket.sent, 0);
    assert.equal(delivered.length, 0);

    // Wicket ball sends once with exact stored score (4/1 in 0.2 ov)
    const wicketResult = await sendWicketNotificationsForBall({
      match_id: TEST_MATCH_ID,
      seq: 2,
      cycle: 1,
      innings: 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      is_wicket: true,
    });
    assert.equal(wicketResult.sent, 1);
    assert.equal(wicketResult.expiredRemoved, 1);
    assert.equal(wicketResult.failed, 1);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].payload.title, /Rohit Sharma/);
    assert.match(delivered[0].payload.body, /Australia/);
    assert.match(delivered[0].payload.body, /Mitchell Starc/);
    assert.match(delivered[0].payload.body, /4\/1/);
    assert.match(delivered[0].payload.body, /0\.2 ov/);
    assert.equal(delivered[0].payload.seq, 2);

    // Duplicate call for same wicket seq does not resend
    const dupResult = await sendWicketNotificationsForBall({
      match_id: TEST_MATCH_ID,
      seq: 2,
      cycle: 1,
      innings: 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      is_wicket: true,
    });
    assert.equal(dupResult.sent, 0);
    assert.equal(delivered.length, 1);

    // Expired 410 subscription was removed automatically from DB
    const remaining = await pool.query(
      'SELECT endpoint FROM push_subscriptions WHERE match_id = $1 ORDER BY endpoint ASC',
      [TEST_MATCH_ID]
    );
    assert.deepEqual(
      remaining.rows.map((r) => r.endpoint),
      [FCM_ENDPOINT_1, APPLE_ENDPOINT]
    );
  });
});

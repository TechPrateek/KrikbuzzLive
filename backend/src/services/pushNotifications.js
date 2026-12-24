const net = require('net');
const webPush = require('web-push');
const pool = require('../db');
const { computeScorecard } = require('./scorecard');
const { ballEvents } = require('./simulator');

const MAX_ENDPOINT_LENGTH = 2048;
const MAX_PUSH_CONCURRENCY = 5;
const PUSH_TIMEOUT_MS = 5000;
const PUSH_TTL_SECONDS = 60;
const MAX_DEDUPE_ENTRIES = 500;

// Allowlist of standard browser Web Push services to block SSRF against arbitrary or internal hosts.
const ALLOWED_PUSH_HOST_EXACT = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.notify.windows.com',
  '.push.services.mozilla.com',
  '.push.opera.com',
];

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+=*$/;

let configuredVapidSignature = null;
let cachedVapidCheck = { sig: null, valid: false, reason: 'uninitialized' };
let testPushSender = null;
const sentKeys = new Set();

function setPushSenderForTest(sender) {
  testPushSender = typeof sender === 'function' ? sender : null;
}

function resetPushDedupeState() {
  sentKeys.clear();
}

function rememberSentKey(key) {
  sentKeys.add(key);
  if (sentKeys.size > MAX_DEDUPE_ENTRIES) {
    const oldest = sentKeys.values().next().value;
    sentKeys.delete(oldest);
  }
}

function isValidVapidSubject(subject) {
  if (typeof subject !== 'string') return false;
  const lower = subject.toLowerCase();
  if (lower.startsWith('https://')) {
    try {
      const parsed = new URL(subject);
      return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }
  if (lower.startsWith('mailto:')) {
    const addr = subject.slice(7);
    if (!addr || /\s/.test(addr)) return false;
    const at = addr.indexOf('@');
    if (at <= 0 || at !== addr.lastIndexOf('@')) return false;
    const domain = addr.slice(at + 1);
    const dot = domain.lastIndexOf('.');
    return dot > 0 && dot < domain.length - 1;
  }
  return false;
}

function getVapidConfig() {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (process.env.VAPID_SUBJECT || '').trim();

  if (!publicKey) {
    return { configured: false, reason: 'missing_public_key', publicKey: null, privateKey: null, subject: null };
  }
  if (!privateKey) {
    return { configured: false, reason: 'missing_private_key', publicKey: null, privateKey: null, subject: null };
  }
  if (!subject) {
    return { configured: false, reason: 'missing_subject', publicKey: null, privateKey: null, subject: null };
  }

  const validSubject = isValidVapidSubject(subject);
  if (!validSubject) {
    return {
      configured: false,
      reason: 'invalid_subject_format',
      publicKey: null,
      privateKey: null,
      subject: null,
    };
  }

  const sig = `${subject}|${publicKey}|${privateKey.length}`;
  if (cachedVapidCheck.sig !== sig) {
    try {
      webPush.setVapidDetails(subject, publicKey, privateKey);
      configuredVapidSignature = sig;
      cachedVapidCheck = { sig, valid: true, reason: null };
    } catch {
      configuredVapidSignature = null;
      cachedVapidCheck = { sig, valid: false, reason: 'invalid_key_pair' };
    }
  }

  if (!cachedVapidCheck.valid) {
    return {
      configured: false,
      reason: cachedVapidCheck.reason,
      publicKey: null,
      privateKey: null,
      subject: null,
    };
  }

  return {
    configured: true,
    reason: null,
    publicKey,
    privateKey,
    subject,
  };
}

function logVapidStartupStatus() {
  const cfg = getVapidConfig();
  if (cfg.configured) {
    const scheme = cfg.subject.toLowerCase().startsWith('mailto:') ? 'mailto:' : 'https://';
    console.info(
      `Web Push VAPID: enabled (publicKeyLen=${cfg.publicKey.length}, subjectScheme=${scheme})`
    );
  } else {
    // Non-secret diagnostic summary so hosting logs show exactly which variable needs fixing.
    console.warn(
      `Web Push VAPID: disabled (reason=${cfg.reason}, hasPublicKey=${Boolean(
        (process.env.VAPID_PUBLIC_KEY || '').trim()
      )}, hasPrivateKey=${Boolean(
        (process.env.VAPID_PRIVATE_KEY || '').trim()
      )}, hasSubject=${Boolean((process.env.VAPID_SUBJECT || '').trim())})`
    );
  }
}

function ensureVapidConfigured() {
  if (testPushSender) {
    return true;
  }
  const cfg = getVapidConfig();
  if (!cfg.configured) {
    return false;
  }
  if (!configuredVapidSignature) {
    webPush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
    configuredVapidSignature = `${cfg.subject}|${cfg.publicKey}|${cfg.privateKey.length}`;
  }
  return true;
}

function isAllowedPushHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;

  // Reject raw IPv4/IPv6 literals outright (including loopback, link-local, RFC1918, cloud metadata).
  const unwrapped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(unwrapped) !== 0) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;

  if (ALLOWED_PUSH_HOST_EXACT.has(host)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function validatePushEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== 'string') {
    return { valid: false, error: 'Subscription endpoint must be a string' };
  }
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LENGTH) {
    return { valid: false, error: 'Subscription endpoint length is invalid' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Subscription endpoint must be a valid URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Subscription endpoint must use HTTPS' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Subscription endpoint must not include credentials' };
  }
  if (!isAllowedPushHost(parsed.hostname)) {
    return { valid: false, error: 'Unsupported or disallowed push service endpoint' };
  }

  return { valid: true, endpoint: parsed.toString() };
}

function validatePushSubscription(subscription) {
  if (!subscription || typeof subscription !== 'object' || Array.isArray(subscription)) {
    return { valid: false, error: 'Invalid push subscription object' };
  }

  const endpointCheck = validatePushEndpoint(subscription.endpoint);
  if (!endpointCheck.valid) {
    return endpointCheck;
  }

  const keys = subscription.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    return { valid: false, error: 'Push subscription keys are required' };
  }

  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';

  if (p256dh.length < 40 || p256dh.length > 200 || !BASE64URL_REGEX.test(p256dh)) {
    return { valid: false, error: 'Invalid push subscription p256dh key' };
  }
  if (auth.length < 12 || auth.length > 100 || !BASE64URL_REGEX.test(auth)) {
    return { valid: false, error: 'Invalid push subscription auth key' };
  }

  return {
    valid: true,
    subscription: {
      endpoint: endpointCheck.endpoint,
      keys: { p256dh, auth },
    },
  };
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function saveSubscription({ userId, matchId, subscription, targetPool = pool }) {
  const check = validatePushSubscription(subscription);
  if (!check.valid) {
    throw createHttpError(400, check.error);
  }

  const { endpoint, keys } = check.subscription;
  const res = await targetPool.query(
    `INSERT INTO push_subscriptions (user_id, match_id, endpoint, p256dh, auth, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id, match_id, endpoint) DO UPDATE
     SET p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         updated_at = NOW()
     RETURNING id`,
    [userId, matchId, endpoint, keys.p256dh, keys.auth]
  );

  return { id: res.rows[0].id, subscribed: true };
}

async function removeSubscription({ userId, matchId, endpoint = null, targetPool = pool }) {
  let res;
  if (typeof endpoint === 'string' && endpoint.trim()) {
    res = await targetPool.query(
      `DELETE FROM push_subscriptions
       WHERE user_id = $1 AND match_id = $2 AND endpoint = $3`,
      [userId, matchId, endpoint.trim()]
    );
  } else {
    res = await targetPool.query(
      `DELETE FROM push_subscriptions
       WHERE user_id = $1 AND match_id = $2`,
      [userId, matchId]
    );
  }
  return { subscribed: false, removed: res.rowCount };
}

async function getSubscriptionStatus({ userId, matchId, endpoint = null, targetPool = pool }) {
  const vapidConfigured = getVapidConfig().configured || Boolean(testPushSender);
  let res;
  if (typeof endpoint === 'string' && endpoint.trim()) {
    res = await targetPool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM push_subscriptions
       WHERE user_id = $1 AND match_id = $2 AND endpoint = $3`,
      [userId, matchId, endpoint.trim()]
    );
  } else {
    res = await targetPool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM push_subscriptions
       WHERE user_id = $1 AND match_id = $2`,
      [userId, matchId]
    );
  }

  const count = res.rows[0]?.cnt || 0;
  return {
    subscribed: count > 0,
    count,
    configured: vapidConfigured,
  };
}

function buildWicketNotificationPayload({ match, ball, scorecard, battingTeam, bowlingTeam }) {
  const batter = ball.batter || 'Batter';
  const bowler = ball.bowler ? ` (${ball.bowler})` : '';
  const scoreText = `${battingTeam} ${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} ov)`;

  return {
    title: `WICKET! ${batter} out`,
    body: `${bowlingTeam} strike${bowler}. ${scoreText}.`,
    matchId: match.id,
    seq: Number(ball.seq),
    cycle: Number(ball.cycle || 1),
    innings: Number(ball.innings || 1),
    url: `/?matchId=${encodeURIComponent(match.id)}`,
    tag: `krikbuzz-wicket-${match.id}-${ball.seq}`,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
  };
}

async function fetchWicketSnapshot(ball, targetPool = pool) {
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const matchRes = await client.query(
      'SELECT id, team_a, team_b, status FROM matches WHERE id = $1',
      [ball.match_id]
    );
    if (matchRes.rows.length === 0) {
      await client.query('COMMIT');
      return null;
    }

    // Score strictly up to this wicket seq so notifications always report exact ball-time score.
    const ballsRes = await client.query(
      `SELECT seq, innings, runs, extra_type, extra_runs, is_wicket, is_legal, batter
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND seq <= $4
       ORDER BY seq ASC`,
      [ball.match_id, ball.cycle, ball.innings, ball.seq]
    );

    await client.query('COMMIT');

    const match = matchRes.rows[0];
    const innings = Number(ball.innings || 1);
    const battingTeam = innings === 2 ? match.team_b : match.team_a;
    const bowlingTeam = innings === 2 ? match.team_a : match.team_b;
    const scorecard = computeScorecard(ballsRes.rows, innings);

    return { match, scorecard, battingTeam, bowlingTeam };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function sendSingleNotification(sub, payloadJson, targetPool = pool) {
  const pushSubscription = {
    endpoint: sub.endpoint,
    keys: {
      p256dh: sub.p256dh,
      auth: sub.auth,
    },
  };

  try {
    if (testPushSender) {
      await testPushSender(pushSubscription, payloadJson, {
        TTL: PUSH_TTL_SECONDS,
        timeout: PUSH_TIMEOUT_MS,
      });
    } else {
      await webPush.sendNotification(pushSubscription, payloadJson, {
        TTL: PUSH_TTL_SECONDS,
        timeout: PUSH_TIMEOUT_MS,
      });
    }
    return { status: 'sent' };
  } catch (err) {
    const statusCode = Number(err?.statusCode || err?.status || 0);
    // Clean up expired or revoked browser push subscriptions automatically.
    if (statusCode === 404 || statusCode === 410) {
      await targetPool
        .query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id])
        .catch(() => {});
      return { status: 'expired_removed' };
    }
    // Never log full endpoint URLs or encryption keys.
    console.warn(`Push delivery failed for subscription #${sub.id} (status ${statusCode || 'error'})`);
    return { status: 'failed' };
  }
}

async function sendWicketNotificationsForBall(ball, { targetPool = pool } = {}) {
  if (!ball || !ball.is_wicket || !ball.match_id) {
    return { sent: 0, expiredRemoved: 0, failed: 0, skipped: true };
  }
  if (!ensureVapidConfigured()) {
    return { sent: 0, expiredRemoved: 0, failed: 0, skipped: true };
  }

  const subsRes = await targetPool.query(
    `SELECT id, endpoint, p256dh, auth
     FROM push_subscriptions
     WHERE match_id = $1
     ORDER BY id ASC`,
    [ball.match_id]
  );

  if (subsRes.rows.length === 0) {
    return { sent: 0, expiredRemoved: 0, failed: 0, skipped: false };
  }

  const snapshot = await fetchWicketSnapshot(ball, targetPool);
  if (!snapshot) {
    return { sent: 0, expiredRemoved: 0, failed: 0, skipped: true };
  }

  const payload = buildWicketNotificationPayload({
    match: snapshot.match,
    ball,
    scorecard: snapshot.scorecard,
    battingTeam: snapshot.battingTeam,
    bowlingTeam: snapshot.bowlingTeam,
  });
  const payloadJson = JSON.stringify(payload);

  const candidates = [];
  for (const sub of subsRes.rows) {
    const dedupeKey = `${ball.match_id}:${ball.seq}:${sub.id}`;
    if (sentKeys.has(dedupeKey)) {
      continue;
    }
    rememberSentKey(dedupeKey);
    candidates.push(sub);
  }

  let sent = 0;
  let expiredRemoved = 0;
  let failed = 0;

  // Bounded concurrency prevents push bursts from slowing down Node.js event loop.
  for (let i = 0; i < candidates.length; i += MAX_PUSH_CONCURRENCY) {
    const batch = candidates.slice(i, i + MAX_PUSH_CONCURRENCY);
    const results = await Promise.all(
      batch.map((sub) => sendSingleNotification(sub, payloadJson, targetPool))
    );
    for (const r of results) {
      if (r.status === 'sent') sent += 1;
      else if (r.status === 'expired_removed') expiredRemoved += 1;
      else failed += 1;
    }
  }

  return { sent, expiredRemoved, failed, skipped: false, payload };
}

// Fire asynchronously after DB commit so simulator ticks and WebSocket broadcasts never wait.
ballEvents.on('ball', (ball) => {
  if (!ball || !ball.is_wicket) return;
  setImmediate(() => {
    sendWicketNotificationsForBall(ball).catch((err) => {
      console.error(`Wicket push error for ${ball.match_id}#${ball.seq}:`, err.message);
    });
  });
});

module.exports = {
  MAX_PUSH_CONCURRENCY,
  PUSH_TIMEOUT_MS,
  getVapidConfig,
  logVapidStartupStatus,
  isAllowedPushHost,
  validatePushEndpoint,
  validatePushSubscription,
  saveSubscription,
  removeSubscription,
  getSubscriptionStatus,
  buildWicketNotificationPayload,
  sendWicketNotificationsForBall,
  setPushSenderForTest,
  resetPushDedupeState,
};

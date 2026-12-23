const pool = require('../db');
const { ballEvents } = require('./simulator');
const { moderateChatMessage } = require('./moderation');

const MAX_MESSAGE_LENGTH = 300;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 10 * 1000;

// In-memory rolling 10-second attempt window per user ID.
const userAttemptTimestamps = new Map();

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function checkChatRateLimit(userId, now = Date.now()) {
  const existing = userAttemptTimestamps.get(userId) || [];
  const recent = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= RATE_LIMIT_MAX_ATTEMPTS) {
    userAttemptTimestamps.set(userId, recent);
    return false;
  }

  recent.push(now);
  userAttemptTimestamps.set(userId, recent);
  return true;
}

function resetChatRateLimits() {
  userAttemptTimestamps.clear();
}

async function sendChatMessage({ matchId, user, text }) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText) {
    throw createHttpError(400, 'Message text cannot be empty');
  }
  if (cleanText.length > MAX_MESSAGE_LENGTH) {
    throw createHttpError(400, `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer`);
  }

  if (!checkChatRateLimit(user.id)) {
    throw createHttpError(429, 'Too many messages. Maximum 5 attempts per 10 seconds.');
  }

  const moderation = await moderateChatMessage(cleanText);
  if (!moderation.allowed) {
    throw createHttpError(422, moderation.reason || 'Message rejected by moderation');
  }

  const insertRes = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, text)
     VALUES ($1, $2, $3)
     RETURNING id, match_id, user_id, text, created_at`,
    [matchId, user.id, cleanText]
  );

  const row = insertRes.rows[0];
  const message = {
    id: row.id,
    match_id: row.match_id,
    user_id: row.user_id,
    user_name: user.name,
    text: row.text,
    created_at: row.created_at,
  };

  ballEvents.emit('chat', message);
  return message;
}

async function getRecentChatMessages(matchId, last = 50) {
  const res = await pool.query(
    `SELECT id, match_id, user_id, user_name, text, created_at
     FROM (
       SELECT c.id, c.match_id, c.user_id, u.name AS user_name, c.text, c.created_at
       FROM chat_messages c
       JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1
       ORDER BY c.id DESC
       LIMIT $2
     ) AS recent
     ORDER BY id ASC`,
    [matchId, last]
  );

  return res.rows;
}

module.exports = {
  MAX_MESSAGE_LENGTH,
  RATE_LIMIT_MAX_ATTEMPTS,
  RATE_LIMIT_WINDOW_MS,
  checkChatRateLimit,
  resetChatRateLimits,
  sendChatMessage,
  getRecentChatMessages,
};

const pool = require('../db');

const DEFAULT_DAILY_REQUEST_LIMIT = 450;
const DEFAULT_COMMENTARY_DAILY_LIMIT = 300;
const DEFAULT_INTERACTIVE_RESERVED_REQUESTS = 150;
const MODERATION_PRIORITY_FLOOR = 20;

const PACIFIC_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function readPositiveInt(envValue, fallback) {
  if (envValue === undefined || envValue === '') return fallback;
  const n = Number(envValue);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function getQuotaLimits() {
  const dailyLimit = readPositiveInt(
    process.env.AI_DAILY_REQUEST_LIMIT,
    DEFAULT_DAILY_REQUEST_LIMIT
  );
  const commentaryDailyLimit = readPositiveInt(
    process.env.AI_COMMENTARY_DAILY_LIMIT,
    DEFAULT_COMMENTARY_DAILY_LIMIT
  );
  const interactiveReserved = readPositiveInt(
    process.env.AI_INTERACTIVE_RESERVED_REQUESTS,
    DEFAULT_INTERACTIVE_RESERVED_REQUESTS
  );
  return { dailyLimit, commentaryDailyLimit, interactiveReserved };
}

// Compute YYYY-MM-DD in America/Los_Angeles (automatically handles PST/PDT DST).
function getPacificDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const parts = PACIFIC_DATE_FORMATTER.formatToParts(date);
  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  const day = parts.find((p) => p.type === 'day').value;
  return `${year}-${month}-${day}`;
}

// Find exact next midnight in America/Los_Angeles across normal 24h and 23h/25h DST days.
function getNextPacificMidnight(now = new Date()) {
  const startMs = (now instanceof Date ? now : new Date(now)).getTime();
  const startDate = getPacificDateKey(startMs);

  let lo = startMs;
  let hi = startMs + 26 * 3600 * 1000;

  // Narrow hourly first to stay well clear of intermediate DST jumps.
  let probe = startMs;
  while (probe <= hi) {
    if (getPacificDateKey(probe) !== startDate) {
      hi = probe;
      lo = Math.max(startMs, probe - 3600 * 1000);
      break;
    }
    probe += 3600 * 1000;
  }

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (getPacificDateKey(mid) === startDate) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return new Date(hi);
}

// Atomically reserve 1 AI request in PostgreSQL respecting category priority:
// moderation > ask > commentary.
async function reserveAiBudget(category, { targetPool = pool, now = new Date() } = {}) {
  const validCategories = ['commentary', 'moderation', 'ask'];
  if (!validCategories.includes(category)) {
    throw new Error(`Unsupported quota category: ${category}`);
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const quotaDate = getPacificDateKey(nowDate);
  const limits = getQuotaLimits();

  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO ai_daily_quota (quota_date)
       VALUES ($1)
       ON CONFLICT (quota_date) DO NOTHING`,
      [quotaDate]
    );

    const rowRes = await client.query(
      `SELECT quota_date, commentary_count, moderation_count, ask_count,
              provider_exhausted, retry_until
       FROM ai_daily_quota
       WHERE quota_date = $1
       FOR UPDATE`,
      [quotaDate]
    );

    const row = rowRes.rows[0];
    if (row.provider_exhausted) {
      const retryUntilMs = row.retry_until ? new Date(row.retry_until).getTime() : null;
      if (!retryUntilMs || nowMs < retryUntilMs) {
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'provider_daily_exhausted',
          quotaDate,
          retryUntil: row.retry_until,
          limits,
        };
      }
    }

    const totalUsed =
      Number(row.commentary_count) + Number(row.moderation_count) + Number(row.ask_count);
    const totalRemaining = limits.dailyLimit - totalUsed;

    if (totalRemaining <= 0) {
      await client.query('COMMIT');
      return {
        allowed: false,
        reason: 'daily_limit_reached',
        quotaDate,
        limits,
        usage: row,
      };
    }

    if (category === 'commentary') {
      const maxAllowedCommentary = Math.min(
        limits.commentaryDailyLimit,
        Math.max(0, limits.dailyLimit - limits.interactiveReserved)
      );
      if (Number(row.commentary_count) >= maxAllowedCommentary) {
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'commentary_budget_exhausted',
          quotaDate,
          limits,
          usage: row,
        };
      }
    }

    // Reserve a small emergency floor strictly for moderation before Ask exhausts the entire interactive pool.
    if (category === 'ask') {
      const moderationFloor = Math.min(
        MODERATION_PRIORITY_FLOOR,
        Math.floor(limits.interactiveReserved * 0.2)
      );
      if (totalRemaining <= moderationFloor) {
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'reserved_for_moderation',
          quotaDate,
          limits,
          usage: row,
        };
      }
    }

    const col =
      category === 'commentary'
        ? 'commentary_count'
        : category === 'moderation'
          ? 'moderation_count'
          : 'ask_count';

    const updateRes = await client.query(
      `UPDATE ai_daily_quota
       SET ${col} = ${col} + 1,
           provider_exhausted = FALSE,
           retry_until = NULL,
           updated_at = NOW()
       WHERE quota_date = $1
       RETURNING quota_date, commentary_count, moderation_count, ask_count,
                 provider_exhausted, retry_until`,
      [quotaDate]
    );

    await client.query('COMMIT');
    return {
      allowed: true,
      reason: null,
      quotaDate,
      limits,
      usage: updateRes.rows[0],
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function markProviderDailyExhausted({
  targetPool = pool,
  now = new Date(),
  retryUntil = null,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const quotaDate = getPacificDateKey(nowDate);
  const resolvedRetryUntil = retryUntil || getNextPacificMidnight(nowDate);

  await targetPool.query(
    `INSERT INTO ai_daily_quota (quota_date, provider_exhausted, retry_until)
     VALUES ($1, TRUE, $2)
     ON CONFLICT (quota_date) DO UPDATE
     SET provider_exhausted = TRUE,
         retry_until = EXCLUDED.retry_until,
         updated_at = NOW()`,
    [quotaDate, resolvedRetryUntil]
  );

  return { quotaDate, retryUntil: resolvedRetryUntil };
}

async function getDailyQuotaStatus({ targetPool = pool, now = new Date() } = {}) {
  const quotaDate = getPacificDateKey(now);
  const limits = getQuotaLimits();
  const res = await targetPool.query(
    `SELECT quota_date, commentary_count, moderation_count, ask_count,
            provider_exhausted, retry_until, updated_at
     FROM ai_daily_quota
     WHERE quota_date = $1`,
    [quotaDate]
  );
  const row = res.rows[0] || {
    quota_date: quotaDate,
    commentary_count: 0,
    moderation_count: 0,
    ask_count: 0,
    provider_exhausted: false,
    retry_until: null,
  };
  return {
    ...row,
    total_used:
      Number(row.commentary_count) + Number(row.moderation_count) + Number(row.ask_count),
    limits,
  };
}

module.exports = {
  DEFAULT_DAILY_REQUEST_LIMIT,
  DEFAULT_COMMENTARY_DAILY_LIMIT,
  DEFAULT_INTERACTIVE_RESERVED_REQUESTS,
  getQuotaLimits,
  getPacificDateKey,
  getNextPacificMidnight,
  reserveAiBudget,
  markProviderDailyExhausted,
  getDailyQuotaStatus,
};

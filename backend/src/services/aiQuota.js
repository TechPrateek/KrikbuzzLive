const pool = require('../db');

const DEFAULT_DAILY_REQUEST_LIMIT = 450;
const DEFAULT_COMMENTARY_DAILY_LIMIT = 300;
const DEFAULT_INTERACTIVE_RESERVED_REQUESTS = 150;
const MODERATION_PRIORITY_FLOOR = 20;

const DEFAULT_CLOUDFLARE_NEURON_LIMIT = 9000;
const DEFAULT_CLOUDFLARE_COMMENTARY_NEURON_LIMIT = 5500;
const DEFAULT_CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS = 3500;
const CLOUDFLARE_MODERATION_NEURON_FLOOR = 500;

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

function getQuotaLimits(provider = 'gemini') {
  if (provider === 'cloudflare') {
    const dailyLimit = readPositiveInt(
      process.env.CLOUDFLARE_DAILY_NEURON_LIMIT,
      DEFAULT_CLOUDFLARE_NEURON_LIMIT
    );
    const commentaryDailyLimit = readPositiveInt(
      process.env.CLOUDFLARE_COMMENTARY_NEURON_LIMIT,
      DEFAULT_CLOUDFLARE_COMMENTARY_NEURON_LIMIT
    );
    const interactiveReserved = readPositiveInt(
      process.env.CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS,
      DEFAULT_CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS
    );
    return {
      unitType: 'neurons',
      dailyLimit,
      commentaryDailyLimit,
      interactiveReserved,
      moderationFloor: Math.min(
        CLOUDFLARE_MODERATION_NEURON_FLOOR,
        Math.floor(interactiveReserved * 0.2)
      ),
    };
  }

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
  return {
    unitType: 'requests',
    dailyLimit,
    commentaryDailyLimit,
    interactiveReserved,
    moderationFloor: Math.min(
      MODERATION_PRIORITY_FLOOR,
      Math.floor(interactiveReserved * 0.2)
    ),
  };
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

// Compute YYYY-MM-DD in UTC (Cloudflare Workers AI free tier resets at 00:00 UTC).
function getUtcDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return date.toISOString().slice(0, 10);
}

function getProviderDateKey(provider = 'gemini', now = new Date()) {
  return provider === 'cloudflare' ? getUtcDateKey(now) : getPacificDateKey(now);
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

function getNextUtcMidnight(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0)
  );
}

function getNextProviderReset(provider = 'gemini', now = new Date()) {
  return provider === 'cloudflare' ? getNextUtcMidnight(now) : getNextPacificMidnight(now);
}

// Atomically reserve AI budget in PostgreSQL respecting provider limits and priority:
// moderation > ask > commentary. Uses request counts for Gemini and neuron estimates for Cloudflare.
async function reserveAiBudget(
  category,
  { provider = 'gemini', estimatedUnits = 1, targetPool = pool, now = new Date() } = {}
) {
  const validCategories = ['commentary', 'moderation', 'ask'];
  if (!validCategories.includes(category)) {
    throw new Error(`Unsupported quota category: ${category}`);
  }

  const normalizedProvider = (provider || 'gemini').trim().toLowerCase();
  const unitsToReserve =
    normalizedProvider === 'cloudflare' ? Math.max(0.1, Number(estimatedUnits) || 1) : 1;

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const quotaDate = getProviderDateKey(normalizedProvider, nowDate);
  const limits = getQuotaLimits(normalizedProvider);

  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO ai_daily_quota (provider, quota_date)
       VALUES ($1, $2)
       ON CONFLICT (provider, quota_date) DO NOTHING`,
      [normalizedProvider, quotaDate]
    );

    const rowRes = await client.query(
      `SELECT provider, quota_date, commentary_count, moderation_count, ask_count,
              units_used, commentary_units, moderation_units, ask_units,
              provider_exhausted, retry_until
       FROM ai_daily_quota
       WHERE provider = $1 AND quota_date = $2
       FOR UPDATE`,
      [normalizedProvider, quotaDate]
    );

    const row = rowRes.rows[0];
    if (row.provider_exhausted) {
      const retryUntilMs = row.retry_until ? new Date(row.retry_until).getTime() : null;
      if (!retryUntilMs || nowMs < retryUntilMs) {
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'provider_daily_exhausted',
          provider: normalizedProvider,
          quotaDate,
          retryUntil: row.retry_until,
          limits,
        };
      }
    }

    const totalUsed =
      normalizedProvider === 'cloudflare'
        ? Number(row.units_used)
        : Number(row.commentary_count) + Number(row.moderation_count) + Number(row.ask_count);
    const totalRemaining = limits.dailyLimit - totalUsed;

    if (totalRemaining < unitsToReserve) {
      await client.query('COMMIT');
      return {
        allowed: false,
        reason: 'daily_limit_reached',
        provider: normalizedProvider,
        quotaDate,
        limits,
        usage: row,
      };
    }

    if (category === 'commentary') {
      const commentaryUsed =
        normalizedProvider === 'cloudflare'
          ? Number(row.commentary_units)
          : Number(row.commentary_count);
      const maxAllowedCommentary = Math.min(
        limits.commentaryDailyLimit,
        Math.max(0, limits.dailyLimit - limits.interactiveReserved)
      );
      if (commentaryUsed + unitsToReserve > maxAllowedCommentary) {
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'commentary_budget_exhausted',
          provider: normalizedProvider,
          quotaDate,
          limits,
          usage: row,
        };
      }
    }

    // Reserve a dedicated floor for moderation before Ask consumes the entire interactive pool.
    if (category === 'ask' && totalRemaining - unitsToReserve < limits.moderationFloor) {
      await client.query('COMMIT');
      return {
        allowed: false,
        reason: 'reserved_for_moderation',
        provider: normalizedProvider,
        quotaDate,
        limits,
        usage: row,
      };
    }

    const countCol =
      category === 'commentary'
        ? 'commentary_count'
        : category === 'moderation'
          ? 'moderation_count'
          : 'ask_count';
    const unitsCol =
      category === 'commentary'
        ? 'commentary_units'
        : category === 'moderation'
          ? 'moderation_units'
          : 'ask_units';

    const updateRes = await client.query(
      `UPDATE ai_daily_quota
       SET ${countCol} = ${countCol} + 1,
           units_used = units_used + $3,
           ${unitsCol} = ${unitsCol} + $3,
           provider_exhausted = FALSE,
           retry_until = NULL,
           updated_at = NOW()
       WHERE provider = $1 AND quota_date = $2
       RETURNING provider, quota_date, commentary_count, moderation_count, ask_count,
                 units_used, commentary_units, moderation_units, ask_units,
                 provider_exhausted, retry_until`,
      [normalizedProvider, quotaDate, unitsToReserve]
    );

    await client.query('COMMIT');
    return {
      allowed: true,
      reason: null,
      provider: normalizedProvider,
      quotaDate,
      reservedUnits: unitsToReserve,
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

// Reconcile conservative pre-reserved neurons with actual provider usage when reported.
async function reconcileAiUsage(
  category,
  { provider = 'cloudflare', quotaDate, reservedUnits, actualUnits, targetPool = pool } = {}
) {
  if (!quotaDate || !Number.isFinite(Number(reservedUnits)) || !Number.isFinite(Number(actualUnits))) {
    return null;
  }
  const normalizedProvider = (provider || 'cloudflare').trim().toLowerCase();
  const delta = Number(actualUnits) - Number(reservedUnits);
  if (Math.abs(delta) < 0.0001) {
    return null;
  }

  const unitsCol =
    category === 'commentary'
      ? 'commentary_units'
      : category === 'moderation'
        ? 'moderation_units'
        : 'ask_units';

  const res = await targetPool.query(
    `UPDATE ai_daily_quota
     SET units_used = GREATEST(0, units_used + $3),
         ${unitsCol} = GREATEST(0, ${unitsCol} + $3),
         updated_at = NOW()
     WHERE provider = $1 AND quota_date = $2
     RETURNING provider, quota_date, units_used, commentary_units, moderation_units, ask_units`,
    [normalizedProvider, quotaDate, delta]
  );
  return res.rows[0] || null;
}

async function markProviderDailyExhausted({
  provider = 'gemini',
  targetPool = pool,
  now = new Date(),
  retryUntil = null,
} = {}) {
  const normalizedProvider = (provider || 'gemini').trim().toLowerCase();
  const nowDate = now instanceof Date ? now : new Date(now);
  const quotaDate = getProviderDateKey(normalizedProvider, nowDate);
  const resolvedRetryUntil = retryUntil || getNextProviderReset(normalizedProvider, nowDate);

  await targetPool.query(
    `INSERT INTO ai_daily_quota (provider, quota_date, provider_exhausted, retry_until)
     VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (provider, quota_date) DO UPDATE
     SET provider_exhausted = TRUE,
         retry_until = EXCLUDED.retry_until,
         updated_at = NOW()`,
    [normalizedProvider, quotaDate, resolvedRetryUntil]
  );

  return { provider: normalizedProvider, quotaDate, retryUntil: resolvedRetryUntil };
}

async function getDailyQuotaStatus({ provider = 'gemini', targetPool = pool, now = new Date() } = {}) {
  const normalizedProvider = (provider || 'gemini').trim().toLowerCase();
  const quotaDate = getProviderDateKey(normalizedProvider, now);
  const limits = getQuotaLimits(normalizedProvider);
  const res = await targetPool.query(
    `SELECT provider, quota_date, commentary_count, moderation_count, ask_count,
            units_used, commentary_units, moderation_units, ask_units,
            provider_exhausted, retry_until, updated_at
     FROM ai_daily_quota
     WHERE provider = $1 AND quota_date = $2`,
    [normalizedProvider, quotaDate]
  );
  const row = res.rows[0] || {
    provider: normalizedProvider,
    quota_date: quotaDate,
    commentary_count: 0,
    moderation_count: 0,
    ask_count: 0,
    units_used: 0,
    commentary_units: 0,
    moderation_units: 0,
    ask_units: 0,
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

async function getAllProviderQuotaStatuses({ targetPool = pool, now = new Date() } = {}) {
  const [gemini, cloudflare] = await Promise.all([
    getDailyQuotaStatus({ provider: 'gemini', targetPool, now }),
    getDailyQuotaStatus({ provider: 'cloudflare', targetPool, now }),
  ]);
  return { gemini, cloudflare };
}

module.exports = {
  DEFAULT_DAILY_REQUEST_LIMIT,
  DEFAULT_COMMENTARY_DAILY_LIMIT,
  DEFAULT_INTERACTIVE_RESERVED_REQUESTS,
  DEFAULT_CLOUDFLARE_NEURON_LIMIT,
  DEFAULT_CLOUDFLARE_COMMENTARY_NEURON_LIMIT,
  DEFAULT_CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS,
  getQuotaLimits,
  getPacificDateKey,
  getUtcDateKey,
  getProviderDateKey,
  getNextPacificMidnight,
  getNextUtcMidnight,
  getNextProviderReset,
  reserveAiBudget,
  reconcileAiUsage,
  markProviderDailyExhausted,
  getDailyQuotaStatus,
  getAllProviderQuotaStatuses,
};

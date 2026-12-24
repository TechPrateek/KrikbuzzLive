process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase-ai-quota-cache-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/db');
const { runMigration } = require('../scripts/migrate');
const {
  getPacificDateKey,
  getNextPacificMidnight,
  reserveAiBudget,
  getDailyQuotaStatus,
} = require('../src/services/aiQuota');
const {
  PROMPT_VERSION,
  MAX_VARIATIONS_PER_KEY,
  isReusableCommentarySafe,
  buildCommentaryCacheKey,
  getCachedCommentary,
  saveCachedCommentary,
} = require('../src/services/commentaryCache');
const { requestCompletion, setAiTestHandler } = require('../src/services/ai');
const {
  generateBallCommentary,
  enqueueCommentaryJob,
  waitForCommentaryIdle,
  resetCommentaryQueue,
  getCommentaryMetrics,
} = require('../src/services/commentary');
const { moderateChatMessage } = require('../src/services/moderation');
const { askMatchQuestion, resetAskRateLimits } = require('../src/services/askMatch');
const {
  insertSimulatedBalls,
  stopAllSimulators,
  recordMatchActivity,
  setViewerCount,
  hasActiveViewersOrActivity,
} = require('../src/services/simulator');

describe('AI daily quota manager, persistent commentary cache, and viewer-aware policy', () => {
  const originalEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_MODEL: process.env.AI_MODEL,
    AI_TIMEOUT_MS: process.env.AI_TIMEOUT_MS,
    AI_DAILY_REQUEST_LIMIT: process.env.AI_DAILY_REQUEST_LIMIT,
    AI_COMMENTARY_DAILY_LIMIT: process.env.AI_COMMENTARY_DAILY_LIMIT,
    AI_INTERACTIVE_RESERVED_REQUESTS: process.env.AI_INTERACTIVE_RESERVED_REQUESTS,
    AI_COMMENTARY_CACHE_MAX_ENTRIES: process.env.AI_COMMENTARY_CACHE_MAX_ENTRIES,
    AI_COMMENTARY_BATCH_SIZE: process.env.AI_COMMENTARY_BATCH_SIZE,
    AI_COMMENTARY_BATCH_WAIT_MS: process.env.AI_COMMENTARY_BATCH_WAIT_MS,
    AI_FALLBACK_ENABLED: process.env.AI_FALLBACK_ENABLED,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    COMMENTARY_ENABLED: process.env.COMMENTARY_ENABLED,
  };

  function restoreEnv() {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  before(async () => {
    await runMigration(pool);
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    resetAskRateLimits();
    await waitForCommentaryIdle();
    setAiTestHandler(null);

    process.env.AI_ENABLED = 'true';
    process.env.AI_PROVIDER = 'gemini';
    process.env.AI_FALLBACK_ENABLED = 'false';
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    process.env.AI_API_KEY = 'mock-key-for-quota-tests';
    process.env.AI_MODEL = 'gemini-3.5-flash-lite';
    process.env.AI_TIMEOUT_MS = '500';
    process.env.AI_DAILY_REQUEST_LIMIT = '450';
    process.env.AI_COMMENTARY_DAILY_LIMIT = '300';
    process.env.AI_INTERACTIVE_RESERVED_REQUESTS = '150';
    process.env.AI_COMMENTARY_CACHE_MAX_ENTRIES = '2000';
    process.env.AI_COMMENTARY_BATCH_SIZE = '3';
    process.env.AI_COMMENTARY_BATCH_WAIT_MS = '20';
    delete process.env.COMMENTARY_ENABLED;

    await pool.query(
      'TRUNCATE chat_messages, predictions, balls, matches, users, ai_daily_quota, ai_commentary_cache RESTART IDENTITY CASCADE'
    );
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ('demo', 'India', 'Australia', 'live')`
    );
  });

  afterEach(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    resetAskRateLimits();
    await waitForCommentaryIdle();
    setAiTestHandler(null);
    restoreEnv();
  });

  after(async () => {
    await pool.end();
  });

  it('tracks daily quota across categories, enforces atomic concurrency limits, and persists across restarts', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '10';
    process.env.AI_COMMENTARY_DAILY_LIMIT = '5';
    process.env.AI_INTERACTIVE_RESERVED_REQUESTS = '5';

    const fixedNow = new Date('2026-06-15T18:00:00Z'); // 11:00 AM PDT in America/Los_Angeles

    // 15 concurrent commentary reservations must atomically allow only 5.
    const results = await Promise.all(
      Array.from({ length: 15 }, () => reserveAiBudget('commentary', { now: fixedNow }))
    );
    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);

    assert.equal(allowed.length, 5);
    assert.equal(blocked.length, 10);
    assert.ok(blocked.every((r) => r.reason === 'commentary_budget_exhausted'));

    // Interactive requests (moderation & ask) can still use the reserved pool.
    const askRes = await reserveAiBudget('ask', { now: fixedNow });
    const modRes = await reserveAiBudget('moderation', { now: fixedNow });
    assert.equal(askRes.allowed, true);
    assert.equal(modRes.allowed, true);

    // Persisted state survives restart (verified directly in PostgreSQL without in-memory counters).
    const status = await getDailyQuotaStatus({ now: fixedNow });
    assert.equal(status.quota_date, '2026-06-15');
    assert.equal(status.commentary_count, 5);
    assert.equal(status.ask_count, 1);
    assert.equal(status.moderation_count, 1);
    assert.equal(status.total_used, 7);
  });

  it('prioritizes moderation over ask and commentary when total budget approaches exhaustion', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '15';
    process.env.AI_COMMENTARY_DAILY_LIMIT = '5';
    process.env.AI_INTERACTIVE_RESERVED_REQUESTS = '10';
    const fixedNow = new Date('2026-06-16T18:00:00Z');

    // Reserve all 5 commentary slots; 6th commentary is blocked.
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await reserveAiBudget('commentary', { now: fixedNow })).allowed, true);
    }
    const extraCommentary = await reserveAiBudget('commentary', { now: fixedNow });
    assert.equal(extraCommentary.allowed, false);
    assert.equal(extraCommentary.reason, 'commentary_budget_exhausted');

    // Moderation floor = min(20, floor(10 * 0.2)) = 2 -> Ask can take 8 of the remaining 10 slots.
    for (let i = 0; i < 8; i += 1) {
      assert.equal((await reserveAiBudget('ask', { now: fixedNow })).allowed, true);
    }
    const askBlocked = await reserveAiBudget('ask', { now: fixedNow });
    assert.equal(askBlocked.allowed, false);
    assert.equal(askBlocked.reason, 'reserved_for_moderation');

    // Final 2 reserved slots still work for moderation, then hit daily_limit_reached.
    assert.equal((await reserveAiBudget('moderation', { now: fixedNow })).allowed, true);
    assert.equal((await reserveAiBudget('moderation', { now: fixedNow })).allowed, true);
    const modCap = await reserveAiBudget('moderation', { now: fixedNow });
    assert.equal(modCap.allowed, false);
    assert.equal(modCap.reason, 'daily_limit_reached');
  });

  it('resets daily budget at America/Los_Angeles midnight across PST and PDT DST transitions', async () => {
    // Winter PST (UTC-8): 2026-01-15T07:59:30Z -> 2026-01-14 23:59:30 PST; +60s -> 2026-01-15 00:00:30 PST
    const beforePstMidnight = new Date('2026-01-15T07:59:30Z');
    const afterPstMidnight = new Date('2026-01-15T08:00:30Z');
    assert.equal(getPacificDateKey(beforePstMidnight), '2026-01-14');
    assert.equal(getPacificDateKey(afterPstMidnight), '2026-01-15');
    assert.equal(
      getNextPacificMidnight(beforePstMidnight).toISOString(),
      '2026-01-15T08:00:00.000Z'
    );

    // Spring-forward 23h DST day in 2026 (March 8, 2026: PST -> PDT)
    const springMorning = new Date('2026-03-08T08:30:00Z'); // 00:30 PST on 2026-03-08
    assert.equal(getPacificDateKey(springMorning), '2026-03-08');
    assert.equal(
      getNextPacificMidnight(springMorning).toISOString(),
      '2026-03-09T07:00:00.000Z'
    );

    // Fall-back 25h DST day in 2026 (Nov 1, 2026: PDT -> PST)
    const fallMorning = new Date('2026-11-01T07:30:00Z'); // 00:30 PDT on 2026-11-01
    assert.equal(getPacificDateKey(fallMorning), '2026-11-01');
    assert.equal(
      getNextPacificMidnight(fallMorning).toISOString(),
      '2026-11-02T08:00:00.000Z'
    );

    process.env.AI_DAILY_REQUEST_LIMIT = '1';
    process.env.AI_COMMENTARY_DAILY_LIMIT = '1';
    process.env.AI_INTERACTIVE_RESERVED_REQUESTS = '0';

    assert.equal((await reserveAiBudget('commentary', { now: beforePstMidnight })).allowed, true);
    assert.equal((await reserveAiBudget('commentary', { now: beforePstMidnight })).allowed, false);

    // Crossing Pacific midnight immediately starts a fresh daily bucket.
    const nextDay = await reserveAiBudget('commentary', { now: afterPstMidnight });
    assert.equal(nextDay.allowed, true);
    assert.equal(nextDay.quotaDate, '2026-01-15');
  });

  it('persists provider daily 429 exhaustion without retrying and separates temporary RPM 429 cooldowns', async () => {
    let fetchCalls = 0;
    const daily429Fetch = async () => {
      fetchCalls += 1;
      return {
        ok: false,
        status: 429,
        headers: new Headers(),
        json: async () => ({
          error: {
            message:
              'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite. Please retry in 17h23m50.08s.',
            details: [
              {
                violations: [
                  {
                    quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                    quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
                  },
                ],
              },
            ],
          },
        }),
      };
    };

    await assert.rejects(
      () =>
        requestCompletion({
          systemPrompt: 's',
          userPrompt: 'u',
          priority: 'interactive',
          category: 'moderation',
          enforceQuota: true,
          fetchImpl: daily429Fetch,
        }),
      (err) => err.code === 'AI_DAILY_QUOTA_EXCEEDED'
    );
    assert.equal(fetchCalls, 1);

    // Next call must fail immediately from persisted DB state without touching fetchImpl.
    await assert.rejects(
      () =>
        requestCompletion({
          systemPrompt: 's',
          userPrompt: 'u',
          priority: 'interactive',
          category: 'ask',
          enforceQuota: true,
          fetchImpl: async () => {
            fetchCalls += 1;
            return { ok: true, status: 200, json: async () => ({}) };
          },
        }),
      (err) => err.code === 'AI_DAILY_QUOTA_EXCEEDED'
    );
    assert.equal(fetchCalls, 1);

    // Moderation must fail closed (status 503 MODERATION_UNAVAILABLE) while Ask falls back deterministically.
    await assert.rejects(
      () => moderateChatMessage('Great batting!', { enforceQuota: true }),
      (err) => err.code === 'MODERATION_UNAVAILABLE' && err.status === 503
    );
    const askFallback = await askMatchQuestion({
      matchId: 'demo',
      question: 'What is the current score?',
      targetPool: pool,
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    assert.equal(askFallback.source, 'fallback');
    assert.equal(fetchCalls, 1);
    assert.ok(askFallback.answer.includes('0/0'));

    // Reset daily table and verify temporary RPM 429 triggers short cooldown without setting provider_exhausted.
    await pool.query('TRUNCATE ai_daily_quota RESTART IDENTITY');
    const rpm429Fetch = async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '20' }),
      json: async () => ({
        error: { message: 'Rate limit reached for requests per minute.' },
      }),
    });
    await assert.rejects(
      () =>
        requestCompletion({
          systemPrompt: 's',
          userPrompt: 'u',
          priority: 'background',
          category: 'commentary',
          enforceQuota: true,
          fetchImpl: rpm429Fetch,
        }),
      (err) => err.code === 'AI_RATE_LIMIT'
    );
    const afterRpmStatus = await getDailyQuotaStatus();
    assert.equal(afterRpmStatus.provider_exhausted, false);

    // Interactive moderation still works during background RPM cooldown (assuming non-429 provider reply).
    const okMod = await moderateChatMessage('Well played India!', {
      enforceQuota: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ allowed: true, reason: 'safe' }) }] } },
          ],
        }),
      }),
    });
    assert.equal(okMod.allowed, true);
  });

  it('caches reusable AI commentary by exact delivery facts, rotates variations, enforces bounds, and isolates keys', async () => {
    const baseBall = {
      match_id: 'demo',
      seq: 1,
      over: 0,
      ball_in_over: 1,
      batter: 'Virat Kohli',
      bowler: 'Mitchell Starc',
      runs: 4,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    };

    // Stateful lines referencing overs/scores must never be cached.
    assert.equal(isReusableCommentarySafe('Over 3 brings a huge 120/2 milestone!'), false);
    assert.equal(
      await saveCachedCommentary(baseBall, 'Over 1 four by Virat Kohli off Starc!'),
      false
    );

    // Isolate cache keys across runs, wickets, extras, and model/prompt changes.
    const baseKey = buildCommentaryCacheKey(baseBall, 'gemini-3.5-flash-lite', PROMPT_VERSION);
    const wideKey = buildCommentaryCacheKey(
      { ...baseBall, runs: 0, extra_type: 'wide', extra_runs: 1 },
      'gemini-3.5-flash-lite',
      PROMPT_VERSION
    );
    const wicketKey = buildCommentaryCacheKey(
      { ...baseBall, runs: 0, is_wicket: true },
      'gemini-3.5-flash-lite',
      PROMPT_VERSION
    );
    const otherModelKey = buildCommentaryCacheKey(baseBall, 'gemini-2.5-flash-lite', PROMPT_VERSION);
    assert.notEqual(baseKey, wideKey);
    assert.notEqual(baseKey, wicketKey);
    assert.notEqual(baseKey, otherModelKey);

    recordMatchActivity('demo');
    let apiCalls = 0;
    const mockFetch = async () => {
      apiCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        seq: 1,
                        commentary: 'Crisp four by Virat Kohli against Mitchell Starc!',
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    // First delivery -> AI call + saved into cache.
    const first = await generateBallCommentary(baseBall, { fetchImpl: mockFetch, enforceQuota: true });
    assert.equal(first.source, 'ai');
    assert.equal(apiCalls, 1);

    // Second matching delivery (different seq, over, ball_in_over) -> Cache hit, zero API calls.
    const second = await generateBallCommentary(
      { ...baseBall, seq: 25, over: 4, ball_in_over: 5 },
      { fetchImpl: mockFetch, enforceQuota: true }
    );
    assert.equal(second.source, 'cache');
    assert.equal(second.commentary, 'Crisp four by Virat Kohli against Mitchell Starc!');
    assert.equal(apiCalls, 1);

    // Different extra type misses cache cleanly and uses mockFetch instead of incompatible cached line.
    const wideRes = await generateBallCommentary(
      { ...baseBall, seq: 26, runs: 0, extra_type: 'wide', extra_runs: 1 },
      {
        fetchImpl: async () => {
          apiCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify([
                          { seq: 26, commentary: 'Wayward wide bowled by Mitchell Starc.' },
                        ]),
                      },
                    ],
                  },
                },
              ],
            }),
          };
        },
        enforceQuota: true,
      }
    );
    assert.equal(wideRes.source, 'ai');
    assert.equal(apiCalls, 2);

    // Verify variation rotation up to MAX_VARIATIONS_PER_KEY and bounded total cache eviction.
    await saveCachedCommentary(baseBall, 'Virat Kohli drives Mitchell Starc cleanly for four!');
    await saveCachedCommentary(baseBall, 'Four runs timed smoothly by Virat Kohli off Starc!');
    const distinctSeen = new Set();
    for (let i = 0; i < MAX_VARIATIONS_PER_KEY; i += 1) {
      const hit = await getCachedCommentary(baseBall);
      distinctSeen.add(hit.commentary);
    }
    assert.equal(distinctSeen.size, MAX_VARIATIONS_PER_KEY);

    process.env.AI_COMMENTARY_CACHE_MAX_ENTRIES = '10';
    for (let i = 0; i < 14; i += 1) {
      await saveCachedCommentary(
        { ...baseBall, batter: `Batter ${i}` },
        `Factual boundary line for Batter ${i} off Starc.`
      );
    }
    const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM ai_commentary_cache');
    assert.equal(countRes.rows[0].cnt, 10);
  });

  it('skips background Gemini calls when 0 viewers are active while keeping continuous balls, cache hits, and fallback non-blocking', async () => {
    // 0 WS viewers and no recent REST match activity -> idle background policy active.
    assert.equal(hasActiveViewersOrActivity('demo'), false);

    // Pre-seed cache for a specific ball tuple; cache miss must use deterministic fallback.
    const cachedBall = {
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      runs: 4,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    };
    await saveCachedCommentary(cachedBall, 'Cached boundary hit by Rohit Sharma off Mitchell Starc.');

    let aiCalled = false;
    setAiTestHandler(async () => {
      aiCalled = true;
      return JSON.stringify([{ seq: 1, commentary: 'Should not run while idle.' }]);
    });

    // Cached delivery while idle reuses cached AI without calling LLM.
    const cacheHitIdle = await generateBallCommentary({
      match_id: 'demo',
      seq: 1,
      over: 0,
      ball_in_over: 1,
      ...cachedBall,
    });
    assert.equal(cacheHitIdle.source, 'cache');
    assert.equal(aiCalled, false);

    // Uncached delivery while idle uses deterministic fallback without calling LLM.
    const cacheMissIdle = await generateBallCommentary({
      match_id: 'demo',
      seq: 2,
      over: 0,
      ball_in_over: 2,
      batter: 'Shubman Gill',
      bowler: 'Pat Cummins',
      runs: 6,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    });
    assert.equal(cacheMissIdle.source, 'fallback');
    assert.equal(cacheMissIdle.reason, 'idle_no_viewers');
    assert.equal(aiCalled, false);

    // Simulator still inserts balls continuously without blocking even when 0 viewers are connected.
    const inserted = await insertSimulatedBalls('demo', 3);
    assert.equal(inserted.length, 3);
    assert.deepEqual(
      inserted.map((b) => b.seq),
      [1, 2, 3]
    );

    // When a viewer connects or watches, enqueueCommentaryJob generates fresh AI and updates metrics.
    setViewerCount('demo', 1);
    assert.equal(hasActiveViewersOrActivity('demo'), true);
    setAiTestHandler(async ({ userPrompt }) => {
      const batch = JSON.parse(userPrompt);
      return JSON.stringify(
        batch.map((item) => ({
          seq: item.seq,
          commentary: `Fresh live line for ${item.batter} against ${item.bowler}.`,
        }))
      );
    });

    for (const ball of inserted) {
      enqueueCommentaryJob(ball);
    }
    await waitForCommentaryIdle();

    const m = getCommentaryMetrics();
    assert.equal(m.freshAi >= 1, true);
    assert.equal(m.cacheMisses >= 1, true);

    const dbBalls = await pool.query('SELECT seq, commentary FROM balls WHERE match_id = $1 ORDER BY seq ASC', [
      'demo',
    ]);
    assert.equal(dbBalls.rows.length, 3);
    assert.ok(dbBalls.rows.every((r) => typeof r.commentary === 'string' && r.commentary.length > 0));
  });
});

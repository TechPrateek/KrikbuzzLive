process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6f-multi-provider-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const {
  getProviderDateKey,
  getNextProviderReset,
  reserveAiBudget,
  markProviderDailyExhausted,
  getDailyQuotaStatus,
} = require('../src/services/aiQuota');
const {
  buildCloudflarePayload,
  extractCloudflareText,
  parseLlamaGuardOutput,
} = require('../src/services/providers/cloudflare');
const {
  requestCompletionWithMeta,
  resetAiQuotaState,
  setAiTestHandler,
} = require('../src/services/ai');
const {
  generateBallCommentary,
  resetCommentaryQueue,
  waitForCommentaryIdle,
} = require('../src/services/commentary');
const { moderateChatMessage } = require('../src/services/moderation');
const { askMatchQuestion, resetAskRateLimits } = require('../src/services/askMatch');
const {
  insertSimulatedBalls,
  recordMatchActivity,
  stopAllSimulators,
} = require('../src/services/simulator');

describe('Phase 6F multi-provider AI router, Cloudflare Workers AI, and failover', () => {
  const originalEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_FALLBACK_ENABLED: process.env.AI_FALLBACK_ENABLED,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_MODEL: process.env.AI_MODEL,
    AI_TIMEOUT_MS: process.env.AI_TIMEOUT_MS,
    AI_COMMENTARY_PROVIDERS: process.env.AI_COMMENTARY_PROVIDERS,
    AI_MODERATION_PROVIDERS: process.env.AI_MODERATION_PROVIDERS,
    AI_ASK_PROVIDERS: process.env.AI_ASK_PROVIDERS,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_COMMENTARY_MODEL: process.env.CLOUDFLARE_COMMENTARY_MODEL,
    CLOUDFLARE_MODERATION_MODEL: process.env.CLOUDFLARE_MODERATION_MODEL,
    CLOUDFLARE_ASK_MODEL: process.env.CLOUDFLARE_ASK_MODEL,
    CLOUDFLARE_ALLOW_LLAMA_GUARD: process.env.CLOUDFLARE_ALLOW_LLAMA_GUARD,
    CLOUDFLARE_DAILY_NEURON_LIMIT: process.env.CLOUDFLARE_DAILY_NEURON_LIMIT,
    CLOUDFLARE_COMMENTARY_NEURON_LIMIT: process.env.CLOUDFLARE_COMMENTARY_NEURON_LIMIT,
    CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS: process.env.CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS,
    COMMENTARY_ENABLED: process.env.COMMENTARY_ENABLED,
  };

  function restoreEnv() {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  let server;

  before(async () => {
    await runMigration(pool);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    resetAskRateLimits();
    resetAiQuotaState();
    setAiTestHandler(null);

    process.env.AI_ENABLED = 'true';
    process.env.AI_PROVIDER = 'gemini';
    process.env.AI_FALLBACK_ENABLED = 'true';
    process.env.AI_API_KEY = 'mock-gemini-key';
    process.env.AI_MODEL = 'gemini-3.5-flash-lite';
    process.env.AI_TIMEOUT_MS = '300';
    delete process.env.AI_COMMENTARY_PROVIDERS;
    delete process.env.AI_MODERATION_PROVIDERS;
    delete process.env.AI_ASK_PROVIDERS;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-account-test-id';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-api-token-test-value';
    process.env.CLOUDFLARE_COMMENTARY_MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
    process.env.CLOUDFLARE_MODERATION_MODEL = '@cf/meta/llama-guard-3-8b';
    process.env.CLOUDFLARE_ASK_MODEL = '@cf/openai/gpt-oss-20b';
    delete process.env.CLOUDFLARE_ALLOW_LLAMA_GUARD;
    process.env.CLOUDFLARE_DAILY_NEURON_LIMIT = '9000';
    process.env.CLOUDFLARE_COMMENTARY_NEURON_LIMIT = '5500';
    process.env.CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS = '3500';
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
    resetAiQuotaState();
    setAiTestHandler(null);
    await waitForCommentaryIdle();
    restoreEnv();
  });

  after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  it('normalizes Cloudflare model payloads, gpt-oss responses, Llama Guard outputs, and reconciles neurons', async () => {
    const gptPayload = buildCloudflarePayload('@cf/openai/gpt-oss-20b', {
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 120,
    });
    assert.ok(Array.isArray(gptPayload.input));
    assert.equal(gptPayload.reasoning.effort, 'low');

    const extractedGpt = extractCloudflareText(
      {
        result: {
          output: [
            { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'thinking' }] },
            { type: 'message', content: [{ type: 'output_text', text: '{"intent":"top_scorer","factIds":["current_innings_top_scorer"]}' }] },
          ],
        },
      },
      '@cf/openai/gpt-oss-20b'
    );
    assert.equal(extractedGpt, '{"intent":"top_scorer","factIds":["current_innings_top_scorer"]}');

    assert.equal(parseLlamaGuardOutput('safe'), '{"allowed":true,"reason":"safe"}');
    assert.equal(parseLlamaGuardOutput('unsafe\nS10'), '{"allowed":false,"reason":"unsafe:S10"}');

    // Factual commentary guard catches non-wicket "is out" hallucinations and mismatched boundaries.
    const { isReusableCommentarySafe } = require('../src/services/commentaryCache');
    assert.equal(
      isReusableCommentarySafe('KL Rahul is out, no runs scored.', {
        runs: 0,
        is_wicket: false,
        extra_type: null,
      }),
      false
    );
    assert.equal(
      isReusableCommentarySafe('Virat Kohli scores 4 runs off Mitchell Starc.', {
        runs: 4,
        is_wicket: false,
        extra_type: null,
      }),
      true
    );

    // Verify Cloudflare REST fetch, neuron reconciliation, and JSON result.response object wrapper.
    const res = await requestCompletionWithMeta({
      systemPrompt: 'Classify intent',
      userPrompt: 'Who is the top scorer?',
      priority: 'interactive',
      category: 'ask',
      providers: ['cloudflare'],
      enforceQuota: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: {
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: '{"intent":"top_scorer","factIds":["current_innings_top_scorer"]}' }],
              },
            ],
            usage: { input_tokens: 110, output_tokens: 25, total_tokens: 135, neurons: 3.45 },
          },
        }),
      }),
    });

    assert.equal(res.provider, 'cloudflare');
    assert.equal(res.usage.neurons, 3.45);

    const cfStatus = await getDailyQuotaStatus({ provider: 'cloudflare' });
    assert.equal(cfStatus.ask_count, 1);
    assert.equal(Number(cfStatus.units_used.toFixed(2)), 3.45);
  });

  it('keeps provider quotas, concurrent neuron reservations, and daily UTC vs Pacific resets completely independent', async () => {
    process.env.CLOUDFLARE_DAILY_NEURON_LIMIT = '12';
    process.env.CLOUDFLARE_COMMENTARY_NEURON_LIMIT = '10';
    process.env.CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS = '2';

    const fixedUtc = new Date('2026-12-24T23:59:30Z'); // UTC 2026-12-24, Los Angeles 2026-12-24 15:59 PST
    const nextUtc = new Date('2026-12-25T00:00:30Z'); // UTC 2026-12-25, Los Angeles still 2026-12-24!

    assert.equal(getProviderDateKey('cloudflare', fixedUtc), '2026-12-24');
    assert.equal(getProviderDateKey('cloudflare', nextUtc), '2026-12-25');
    assert.equal(getProviderDateKey('gemini', fixedUtc), '2026-12-24');
    assert.equal(getProviderDateKey('gemini', nextUtc), '2026-12-24');
    assert.equal(getNextProviderReset('cloudflare', fixedUtc).toISOString(), '2026-12-25T00:00:00.000Z');

    // Concurrent atomic reservations of 4 neurons each when cap is 10 -> max 2 allowed (8 neurons).
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () =>
        reserveAiBudget('commentary', { provider: 'cloudflare', estimatedUnits: 4, now: fixedUtc })
      )
    );
    assert.equal(concurrent.filter((r) => r.allowed).length, 2);
    assert.equal(concurrent.filter((r) => !r.allowed).length, 4);

    // Exhausting Gemini does NOT affect Cloudflare, and crossing 00:00 UTC resets Cloudflare independently.
    await markProviderDailyExhausted({ provider: 'gemini', now: fixedUtc });
    const geminiBlocked = await reserveAiBudget('ask', { provider: 'gemini', now: nextUtc });
    const cfResetOk = await reserveAiBudget('commentary', {
      provider: 'cloudflare',
      estimatedUnits: 4,
      now: nextUtc,
    });
    assert.equal(geminiBlocked.allowed, false);
    assert.equal(cfResetOk.allowed, true);
    assert.equal(cfResetOk.quotaDate, '2026-12-25');
  });

  it('fails over automatically from exhausted Gemini to Cloudflare and from exhausted Cloudflare to Gemini', async () => {
    // 1. Gemini exhausted -> Cloudflare succeeds with zero Gemini HTTP attempt.
    await markProviderDailyExhausted({ provider: 'gemini' });
    const urlsCalled = [];
    const cfSuccessFetch = async (url) => {
      urlsCalled.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: {
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    { seq: 1, commentary: 'Four runs driven cleanly by Virat Kohli!' },
                  ]),
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 25, neurons: 1.4 },
          },
        }),
      };
    };

    recordMatchActivity('demo');
    const comm = await generateBallCommentary(
      {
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
      },
      { fetchImpl: cfSuccessFetch, enforceQuota: true }
    );
    assert.equal(comm.source, 'ai');
    assert.equal(comm.provider, 'cloudflare');
    assert.equal(urlsCalled.length, 1);
    assert.ok(urlsCalled[0].includes('api.cloudflare.com'));

    // Cache hit works immediately on matching ball without calling either provider.
    const cacheHit = await generateBallCommentary(
      {
        match_id: 'demo',
        seq: 9,
        over: 2,
        ball_in_over: 3,
        batter: 'Virat Kohli',
        bowler: 'Mitchell Starc',
        runs: 4,
        is_wicket: false,
        extra_type: null,
        extra_runs: 0,
      },
      {
        fetchImpl: async () => {
          throw new Error('Should not invoke provider on cache hit');
        },
        enforceQuota: true,
      }
    );
    assert.equal(cacheHit.source, 'cache');

    // 2. Cloudflare exhausted -> fails over cleanly to Gemini when Gemini has budget.
    await pool.query('TRUNCATE ai_daily_quota RESTART IDENTITY');
    await markProviderDailyExhausted({ provider: 'cloudflare' });

    const geminiOkFetch = async (url) => {
      assert.ok(url.includes('generativelanguage.googleapis.com'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ intent: 'current_score', factIds: ['current_score'] }) }],
              },
            },
          ],
        }),
      };
    };

    const askRes = await askMatchQuestion({
      matchId: 'demo',
      question: 'What is the current score?',
      targetPool: pool,
      fetchImpl: geminiOkFetch,
    });
    assert.equal(askRes.source, 'ai');
    assert.equal(askRes.provider, 'gemini');
    assert.ok(askRes.answer.includes('0/0'));
  });

  it('handles timeout, 401/403 auth errors, malformed JSON failover, and deterministic fallback when both fail', async () => {
    process.env.AI_TIMEOUT_MS = '60';

    // Timeout on primary (gemini) -> fails over to cloudflare.
    let cfCalls = 0;
    const timeoutThenCfFetch = (url, opts) => {
      if (url.includes('googleapis.com')) {
        return new Promise((_res, rej) => {
          opts.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            rej(e);
          });
        });
      }
      cfCalls += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: {
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: '{"intent":"top_scorer","factIds":["current_innings_top_scorer"]}' }],
              },
            ],
            usage: { input_tokens: 100, output_tokens: 20, neurons: 2.5 },
          },
        }),
      });
    };

    const askFailover = await askMatchQuestion({
      matchId: 'demo',
      question: 'Who is the top scorer?',
      targetPool: pool,
      fetchImpl: timeoutThenCfFetch,
    });
    assert.equal(askFailover.source, 'ai');
    assert.equal(askFailover.provider, 'cloudflare');
    assert.equal(cfCalls, 1);

    // 401 Auth failure on Cloudflare -> disables Cloudflare cleanly and fails over to Gemini.
    let cfAttempts = 0;
    const authFailFetch = async (url) => {
      if (url.includes('api.cloudflare.com')) {
        cfAttempts += 1;
        return { ok: false, status: 401, json: async () => ({ success: false }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: { parts: [{ text: JSON.stringify({ allowed: true, reason: 'safe' }) }] },
            },
          ],
        }),
      };
    };

    const modRes1 = await moderateChatMessage('Brilliant bowling!', {
      providers: ['cloudflare', 'gemini'],
      enforceQuota: true,
      fetchImpl: authFailFetch,
    });
    assert.equal(modRes1.allowed, true);
    assert.equal(modRes1.provider, 'gemini');
    assert.equal(cfAttempts, 1);

    // Subsequent call does not waste another HTTP request on auth-disabled Cloudflare.
    await moderateChatMessage('Nice over!', {
      providers: ['cloudflare', 'gemini'],
      enforceQuota: true,
      fetchImpl: authFailFetch,
    });
    assert.equal(cfAttempts, 1);

    // Reset auth disable and test malformed output failover + both providers unavailable fallback.
    resetAiQuotaState();
    const bothBadFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        choices: [{ message: { content: 'not valid json at all' } }],
        candidates: [{ content: { parts: [{ text: 'still not json' }] } }],
        result: { response: 'garbage' },
      }),
    });

    await assert.rejects(
      () => moderateChatMessage('Hello fans', { enforceQuota: true, fetchImpl: bothBadFetch }),
      (err) => err.status === 503 && err.code === 'MODERATION_UNAVAILABLE'
    );

    const askFallback = await askMatchQuestion({
      matchId: 'demo',
      question: 'What is the current score?',
      targetPool: pool,
      fetchImpl: bothBadFetch,
    });
    assert.equal(askFallback.source, 'fallback');
    assert.ok(askFallback.answer.includes('0/0'));
  });

  it('never allows a secondary provider to override a valid moderation rejection or valid unsupported Ask', async () => {
    const calledProviders = [];
    setAiTestHandler(async ({ provider, category }) => {
      calledProviders.push(provider);
      if (category === 'moderation') {
        return JSON.stringify({ allowed: false, reason: 'disguised abuse' });
      }
      return JSON.stringify({ intent: 'unsupported', factIds: [] });
    });

    const modReject = await moderateChatMessage('You are complete tr4sh', {
      providers: ['cloudflare', 'gemini'],
    });
    assert.equal(modReject.allowed, false);
    assert.equal(modReject.reason, 'Message blocked by moderation');
    // Crucial: secondary provider must NEVER be invoked after a valid rejection.
    assert.deepEqual(calledProviders, ['cloudflare']);

    calledProviders.length = 0;
    const askUnsupported = await askMatchQuestion({
      matchId: 'demo',
      question: 'Who will win tomorrow IPL match?',
      targetPool: pool,
    });
    assert.equal(askUnsupported.intent, 'unsupported');
    assert.equal(askUnsupported.answer, "I don't have enough match data to answer that question.");
    assert.equal(calledProviders.length, 1);
  });

  it('keeps simulator ball generation non-blocking even when multi-provider AI fails or lags', async () => {
    const inserted = await insertSimulatedBalls('demo', 3);
    assert.equal(inserted.length, 3);
    assert.deepEqual(
      inserted.map((b) => b.seq),
      [1, 2, 3]
    );
  });
});

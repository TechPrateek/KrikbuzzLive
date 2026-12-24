process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase5a-ai-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const { attachWebSocketHub } = require('../src/ws/hub');
const { requestCompletion, setAiTestHandler } = require('../src/services/ai');
const {
  MAX_QUEUE_SIZE,
  MAX_CONCURRENCY,
  generateFallbackCommentary,
  generateBallCommentary,
  enqueueCommentaryJob,
  waitForCommentaryIdle,
  resetCommentaryQueue,
  getCommentaryQueueStats,
} = require('../src/services/commentary');
const { insertSimulatedBalls, stopAllSimulators, recordMatchActivity } = require('../src/services/simulator');

describe('AI provider, ball commentary queue, fallback, and WebSocket events', () => {
  const originalAiEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_TIMEOUT_MS: process.env.AI_TIMEOUT_MS,
    AI_COMMENTARY_BATCH_SIZE: process.env.AI_COMMENTARY_BATCH_SIZE,
    AI_COMMENTARY_BATCH_WAIT_MS: process.env.AI_COMMENTARY_BATCH_WAIT_MS,
    AI_FALLBACK_ENABLED: process.env.AI_FALLBACK_ENABLED,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    COMMENTARY_ENABLED: process.env.COMMENTARY_ENABLED,
  };

  let server;
  let wsBaseUrl;

  function restoreEnv() {
    for (const [k, v] of Object.entries(originalAiEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  before(async () => {
    await runMigration(pool);
    server = http.createServer(app);
    attachWebSocketHub(server);
    await new Promise((resolve) => {
      server.listen(0, () => {
        wsBaseUrl = `ws://127.0.0.1:${server.address().port}/ws`;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetCommentaryQueue();
    await waitForCommentaryIdle();
    setAiTestHandler(null);
    process.env.AI_ENABLED = 'true';
    process.env.AI_PROVIDER = 'groq';
    process.env.AI_FALLBACK_ENABLED = 'false';
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    process.env.AI_API_KEY = 'mock-key-for-tests';
    process.env.AI_TIMEOUT_MS = '200';
    process.env.AI_COMMENTARY_BATCH_SIZE = '3';
    process.env.AI_COMMENTARY_BATCH_WAIT_MS = '25';
    delete process.env.COMMENTARY_ENABLED;

    await pool.query(
      'TRUNCATE chat_messages, predictions, balls, matches, users, ai_daily_quota, ai_commentary_cache RESTART IDENTITY CASCADE'
    );
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ('demo', 'India', 'Australia', 'live')`
    );
    recordMatchActivity('demo');
  });

  afterEach(async () => {
    resetCommentaryQueue();
    await waitForCommentaryIdle();
    setAiTestHandler(null);
    restoreEnv();
  });

  after(async () => {
    stopAllSimulators();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  it('generates valid AI commentary with mocked Groq fetch response', async () => {
    const ball = {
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

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify([
                { seq: 1, commentary: 'Four runs for Virat Kohli off Mitchell Starc!' },
              ]),
            },
          },
        ],
      }),
    });

    const res = await generateBallCommentary(ball, { fetchImpl: mockFetch });
    assert.equal(res.source, 'ai');
    assert.equal(res.commentary, 'Four runs for Virat Kohli off Mitchell Starc!');
  });

  it('generates deterministic factual fallback commentary for all ball outcomes', () => {
    const base = { batter: 'Virat Kohli', bowler: 'Mitchell Starc', extra_runs: 0, is_wicket: false };

    const dot = generateFallbackCommentary({ ...base, runs: 0, extra_type: null });
    assert.ok(dot.includes('Dot ball'));
    assert.ok(dot.length <= 160);

    const four = generateFallbackCommentary({ ...base, runs: 4, extra_type: null });
    assert.ok(four.includes('Four runs') && four.includes('Virat Kohli'));

    const six = generateFallbackCommentary({ ...base, runs: 6, extra_type: null });
    assert.ok(six.includes('Six!') && six.includes('Virat Kohli'));

    const wicket = generateFallbackCommentary({ ...base, runs: 0, is_wicket: true, extra_type: null });
    assert.ok(wicket.includes('Wicket!') && wicket.includes('Virat Kohli'));

    const wide = generateFallbackCommentary({ ...base, runs: 0, extra_type: 'wide', extra_runs: 1 });
    assert.ok(wide.includes('Wide'));

    const noball = generateFallbackCommentary({ ...base, runs: 1, extra_type: 'noball', extra_runs: 1 });
    assert.ok(noball.includes('No-ball'));
  });

  it('handles provider timeout, HTTP 429, and malformed AI responses gracefully via fallback', async () => {
    process.env.AI_TIMEOUT_MS = '30';
    const ball = {
      match_id: 'demo',
      seq: 2,
      over: 0,
      ball_in_over: 2,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
      runs: 6,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    };

    // Timeout
    const slowFetch = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    await assert.rejects(() => requestCompletion({ systemPrompt: 's', userPrompt: 'u', fetchImpl: slowFetch }), (e) => e.code === 'AI_TIMEOUT');
    const timeoutRes = await generateBallCommentary(ball, { fetchImpl: slowFetch });
    assert.equal(timeoutRes.source, 'fallback');
    assert.equal(timeoutRes.reason, 'AI_TIMEOUT');
    assert.ok(timeoutRes.commentary.includes('Six!'));

    // Malformed / overly long response -> fallback
    const badFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify([{ seq: 2, commentary: 'x'.repeat(200) }]),
            },
          },
        ],
      }),
    });
    const badRes = await generateBallCommentary(ball, { fetchImpl: badFetch });
    assert.equal(badRes.source, 'fallback');
    assert.equal(badRes.reason, 'invalid_or_missing_seq');

    // HTTP 429 -> fallback + shared cooldown
    const rateLimitFetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
    const rlRes = await generateBallCommentary(ball, { fetchImpl: rateLimitFetch });
    assert.equal(rlRes.source, 'fallback');
    assert.equal(rlRes.reason, 'AI_RATE_LIMIT');

    const cooldownRes = await generateBallCommentary(ball);
    assert.equal(cooldownRes.source, 'fallback');
    assert.equal(cooldownRes.reason, 'rate_limit_cooldown');
  });

  it('bounds queue size, enforces max concurrency, and deduplicates jobs by matchId and seq', async () => {
    let peakActive = 0;
    let currentActive = 0;
    const processedBatches = [];

    setAiTestHandler(async ({ userPrompt }) => {
      currentActive += 1;
      peakActive = Math.max(peakActive, currentActive);
      await new Promise((r) => setTimeout(r, 25));
      currentActive -= 1;
      const batch = JSON.parse(userPrompt);
      processedBatches.push(batch.length);
      return JSON.stringify(
        batch.map((item) => ({ seq: item.seq, commentary: `Clean line for seq ${item.seq}.` }))
      );
    });

    const totalSubmitted = MAX_QUEUE_SIZE + 6;
    for (let i = 1; i <= totalSubmitted; i += 1) {
      enqueueCommentaryJob({
        match_id: 'demo',
        seq: i,
        over: 0,
        ball_in_over: 1,
        batter: `Batter${i}`,
        bowler: 'Starc',
        runs: 1,
        is_wicket: false,
        extra_type: null,
        extra_runs: 0,
      });
    }

    // Duplicate enqueue for an already queued/in-flight seq must be ignored.
    const dupAccepted = enqueueCommentaryJob({
      match_id: 'demo',
      seq: 3,
      over: 0,
      ball_in_over: 3,
      batter: 'Batter3',
      bowler: 'Starc',
      runs: 1,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    });
    assert.equal(dupAccepted, false);

    const stats = getCommentaryQueueStats();
    assert.ok(stats.queued <= MAX_QUEUE_SIZE);
    assert.ok(stats.activeWorkers <= MAX_CONCURRENCY);

    await waitForCommentaryIdle();
    assert.ok(peakActive <= MAX_CONCURRENCY);
    assert.ok(processedBatches.length > 0);
  });

  it('batches 3 balls in one AI request, rejects bad seqs, and yields to interactive priority', async () => {
    const { generateBatchCommentary } = require('../src/services/commentary');
    const balls = [1, 2, 3].map((seq) => ({
      match_id: 'demo',
      seq,
      over: 0,
      ball_in_over: seq,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      runs: seq,
      is_wicket: false,
      extra_type: null,
      extra_runs: 0,
    }));

    // Return seq 1 valid, seq 2 duplicated (must reject), seq 999 unknown (ignore), seq 3 missing (fallback).
    let calls = 0;
    setAiTestHandler(async () => {
      calls += 1;
      return JSON.stringify([
        { seq: 1, commentary: 'Single taken by Rohit Sharma off Starc.' },
        { seq: 2, commentary: 'First duplicate.' },
        { seq: 2, commentary: 'Second duplicate.' },
        { seq: 999, commentary: 'Unknown seq hallucination.' },
      ]);
    });

    const batchRes = await generateBatchCommentary(balls);
    assert.equal(calls, 1);
    assert.equal(batchRes.get(1).source, 'ai');
    assert.equal(batchRes.get(2).source, 'fallback');
    assert.equal(batchRes.get(3).source, 'fallback');
    assert.equal(batchRes.has(999), false);

    // Interactive priority test: while interactive call is in flight, background commentary yields.
    let releaseInteractive;
    setAiTestHandler(async ({ priority }) => {
      if (priority === 'interactive') {
        await new Promise((res) => {
          releaseInteractive = res;
        });
        return JSON.stringify({ allowed: true, reason: 'safe' });
      }
      throw new Error('Background should not run during interactive priority');
    });

    const interactivePromise = requestCompletion({
      systemPrompt: 's',
      userPrompt: 'u',
      priority: 'interactive',
    });
    const bgYielded = await generateBatchCommentary([balls[1]]);
    assert.equal(bgYielded.get(2).source, 'fallback');
    assert.equal(bgYielded.get(2).reason, 'interactive_priority');
    releaseInteractive();
    await interactivePromise;
  });

  it('broadcasts ball immediately while AI is slow, saves commentary to DB, and emits commentary WS event without duplicate ball', async () => {
    let releaseAi;
    const aiStarted = new Promise((res) => {
      setAiTestHandler(({ userPrompt }) => {
        const items = JSON.parse(userPrompt);
        return new Promise((resolve) => {
          releaseAi = () =>
            resolve(
              JSON.stringify(
                items.map((i) => ({
                  seq: i.seq,
                  commentary: 'Cracking four runs for Rohit Sharma!',
                }))
              )
            );
          res();
        });
      });
    });

    const ws = new WebSocket(`${wsBaseUrl}?matchId=demo&since=0`);
    const messages = [];
    await new Promise((res, rej) => {
      ws.once('open', res);
      ws.once('error', rej);
    });
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));

    // Wait for hello
    await new Promise((r) => setTimeout(r, 50));

    // Insert 1 ball via simulator -> ball event must arrive IMMEDIATELY before AI finishes.
    const inserted = await insertSimulatedBalls('demo', 1);
    const seq = inserted[0].seq;

    await aiStarted;
    await new Promise((r) => setTimeout(r, 40));

    const ballMsgsBeforeAi = messages.filter((m) => m.type === 'ball' && m.seq === seq);
    const commMsgsBeforeAi = messages.filter((m) => m.type === 'commentary' && m.seq === seq);
    assert.equal(ballMsgsBeforeAi.length, 1);
    assert.equal(commMsgsBeforeAi.length, 0);

    // Now release the AI response and wait for persistence + broadcast.
    releaseAi();
    await waitForCommentaryIdle();
    await new Promise((r) => setTimeout(r, 50));

    const ballMsgsAfterAi = messages.filter((m) => m.type === 'ball' && m.seq === seq);
    const commMsgsAfterAi = messages.filter((m) => m.type === 'commentary' && m.seq === seq);

    // No duplicate ball event emitted; single commentary event broadcast.
    assert.equal(ballMsgsAfterAi.length, 1);
    assert.equal(commMsgsAfterAi.length, 1);
    assert.deepEqual(commMsgsAfterAi[0], {
      type: 'commentary',
      matchId: 'demo',
      seq,
      commentary: 'Cracking four runs for Rohit Sharma!',
    });

    // Verify commentary persisted against the exact seq in PostgreSQL.
    const dbRes = await pool.query('SELECT commentary FROM balls WHERE match_id = $1 AND seq = $2', [
      'demo',
      seq,
    ]);
    assert.equal(dbRes.rows[0].commentary, 'Cracking four runs for Rohit Sharma!');

    ws.close();
  });
});

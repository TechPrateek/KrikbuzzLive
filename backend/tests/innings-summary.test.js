process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6g-innings-summary-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');
const pool = require('../src/db');
const app = require('../src/app');
const { runMigration } = require('../scripts/migrate');
const { attachWebSocketHub } = require('../src/ws/hub');
const { ballEvents, stopAllSimulators } = require('../src/services/simulator');
const { setAiTestHandler, resetAiQuotaState } = require('../src/services/ai');
const { markProviderDailyExhausted } = require('../src/services/aiQuota');
const {
  isInningsCompleted,
  buildCompletedInningsFacts,
  buildSummaryFactRegistry,
  validateSummarySelection,
  ensureInningsSummary,
  recoverMissingInningsSummaries,
  waitForSummaryIdle,
  resetInningsSummaryQueue,
} = require('../src/services/inningsSummary');

const TEST_MATCH_ID = 'summary-test';

function makeBall({
  matchId = TEST_MATCH_ID,
  seq,
  cycle = 1,
  innings = 1,
  over = 0,
  ballInOver = 1,
  batter = 'Virat Kohli',
  bowler = 'Mitchell Starc',
  runs = 1,
  extraType = null,
  extraRuns = 0,
  isWicket = false,
  isLegal = true,
}) {
  return {
    match_id: matchId,
    seq,
    cycle,
    innings,
    over,
    ball_in_over: ballInOver,
    batter,
    bowler,
    runs,
    extra_type: extraType,
    extra_runs: extraRuns,
    is_wicket: isWicket,
    is_legal: isLegal,
    commentary: null,
  };
}

async function insertBalls(balls) {
  const inserted = [];
  for (const b of balls) {
    const res = await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, "over", ball_in_over,
         batter, bowler, runs, extra_type, extra_runs, is_wicket, is_legal, commentary
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING seq, match_id, cycle, innings, "over", ball_in_over,
                 batter, bowler, runs, extra_type, extra_runs,
                 is_wicket, is_legal, commentary, created_at`,
      [
        b.match_id,
        b.seq,
        b.cycle,
        b.innings,
        b.over,
        b.ball_in_over,
        b.batter,
        b.bowler,
        b.runs,
        b.extra_type,
        b.extra_runs,
        b.is_wicket,
        b.is_legal,
        b.commentary,
      ]
    );
    inserted.push(res.rows[0]);
  }
  return inserted;
}

function buildTwentyOverBalls({
  matchId = TEST_MATCH_ID,
  startSeq = 1,
  cycle = 1,
  innings = 1,
  runsPerBall = 1,
  includeBigOver = true,
}) {
  const balls = [];
  let seq = startSeq;
  for (let over = 0; over < 20; over += 1) {
    for (let b = 1; b <= 6; b += 1) {
      const isBigOver = includeBigOver && over === 16;
      balls.push(
        makeBall({
          matchId,
          seq: seq++,
          cycle,
          innings,
          over,
          ballInOver: b,
          batter: b % 2 === 1 ? 'Virat Kohli' : 'Rohit Sharma',
          bowler: over % 2 === 0 ? 'Mitchell Starc' : 'Pat Cummins',
          runs: isBigOver ? 4 : runsPerBall,
          isWicket: over === 19 && b === 3,
        })
      );
    }
  }
  return balls;
}

function buildAllOutBalls({ matchId = TEST_MATCH_ID, startSeq = 1, cycle = 1, innings = 1 }) {
  const balls = [];
  let seq = startSeq;
  // Add one wide before the first wicket to ensure illegal deliveries are handled correctly.
  balls.push(
    makeBall({
      matchId,
      seq: seq++,
      cycle,
      innings,
      over: 0,
      ballInOver: 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      runs: 0,
      extraType: 'wide',
      extraRuns: 1,
      isLegal: false,
    })
  );
  for (let i = 0; i < 10; i += 1) {
    const over = Math.floor(i / 6);
    const ballInOver = (i % 6) + 1;
    balls.push(
      makeBall({
        matchId,
        seq: seq++,
        cycle,
        innings,
        over,
        ballInOver,
        batter: i % 2 === 0 ? 'Rohit Sharma' : 'Shubman Gill',
        bowler: over === 0 ? 'Mitchell Starc' : 'Josh Hazlewood',
        runs: 0,
        isWicket: true,
        isLegal: true,
      })
    );
  }
  return balls;
}

function createJsonResponse(url, server) {
  const addr = server.address();
  return fetch(`http://127.0.0.1:${addr.port}${url}`);
}

describe('Phase 6G AI Innings Summary (G2)', () => {
  const originalEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_FALLBACK_ENABLED: process.env.AI_FALLBACK_ENABLED,
    AI_API_KEY: process.env.AI_API_KEY,
    AI_SUMMARY_PROVIDERS: process.env.AI_SUMMARY_PROVIDERS,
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

  let server;
  let wss;

  before(async () => {
    await runMigration(pool);
    server = http.createServer(app);
    wss = attachWebSocketHub(server);
    await new Promise((resolve) => server.listen(0, resolve));
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetInningsSummaryQueue();
    resetAiQuotaState();
    setAiTestHandler(null);

    process.env.AI_ENABLED = 'true';
    process.env.AI_PROVIDER = 'gemini';
    process.env.AI_FALLBACK_ENABLED = 'false';
    process.env.AI_API_KEY = 'mock-gemini-key';
    process.env.COMMENTARY_ENABLED = 'false';
    delete process.env.AI_SUMMARY_PROVIDERS;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;

    await pool.query('DELETE FROM innings_summaries WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM balls WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM ai_daily_quota');
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ($1, 'India', 'Australia', 'live')`,
      [TEST_MATCH_ID]
    );
  });

  afterEach(() => {
    setAiTestHandler(null);
    resetAiQuotaState();
    resetInningsSummaryQueue();
    restoreEnv();
  });

  after(async () => {
    if (wss) wss.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await new Promise((r) => setTimeout(r, 100));
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]).catch(() => {});
    await pool.end();
  });

  it('detects completion for 20 overs, all-out, and 2nd-innings chase while ignoring incomplete innings', () => {
    assert.deepEqual(
      isInningsCompleted({ runs: 95, wickets: 3, legalBalls: 60 }, { innings: 1 }),
      { completed: false, reason: null }
    );
    assert.deepEqual(
      isInningsCompleted({ runs: 162, wickets: 5, legalBalls: 120 }, { innings: 1 }),
      { completed: true, reason: 'overs_completed' }
    );
    assert.deepEqual(
      isInningsCompleted({ runs: 88, wickets: 10, legalBalls: 44 }, { innings: 1 }),
      { completed: true, reason: 'all_out' }
    );
    assert.deepEqual(
      isInningsCompleted({ runs: 150, wickets: 4, legalBalls: 98 }, { innings: 2, target: 150 }),
      { completed: true, reason: 'target_achieved' }
    );
  });

  it('builds exact verified stats including extras, bye exclusion, and 0-run safety', () => {
    const match = { id: TEST_MATCH_ID, team_a: 'India', team_b: 'Australia' };
    const zeroBalls = buildTwentyOverBalls({ runsPerBall: 0, includeBigOver: false }).map((b) => ({
      ...b,
      is_wicket: false,
    }));
    const zeroFacts = buildCompletedInningsFacts({
      match,
      cycle: 1,
      innings: 1,
      currentBalls: zeroBalls,
    });
    assert.equal(zeroFacts.runs, 0);
    assert.equal(zeroFacts.wickets, 0);
    assert.equal(zeroFacts.topScorer, null);
    assert.equal(zeroFacts.leadingWicketTaker, null);
    const zeroRegistry = buildSummaryFactRegistry(zeroFacts);
    assert.ok(Object.keys(zeroRegistry).length >= 3);
    assert.equal(zeroRegistry.leading_wicket_taker, undefined);

    const inn1Balls = [
      makeBall({ seq: 1, over: 0, ballInOver: 1, runs: 4, batter: 'Rohit Sharma', bowler: 'Mitchell Starc' }),
      makeBall({ seq: 2, over: 0, ballInOver: 2, runs: 0, extraType: 'wide', extraRuns: 1, isLegal: false, bowler: 'Mitchell Starc' }),
      makeBall({ seq: 3, over: 0, ballInOver: 3, runs: 0, extraType: 'bye', extraRuns: 2, isLegal: true, bowler: 'Mitchell Starc' }),
      makeBall({ seq: 4, over: 0, ballInOver: 4, runs: 6, batter: 'Rohit Sharma', bowler: 'Mitchell Starc' }),
    ];
    const stats = buildCompletedInningsFacts({
      match,
      cycle: 1,
      innings: 1,
      currentBalls: inn1Balls,
    });
    assert.equal(stats.runs, 13);
    assert.equal(stats.legalBalls, 3);
    assert.equal(stats.extras.total, 3);
    assert.equal(stats.extras.wides, 1);
    assert.equal(stats.extras.byes, 2);
    assert.equal(stats.batterBoundaries.fours, 1);
    assert.equal(stats.batterBoundaries.sixes, 1);
    assert.equal(stats.topScorer.name, 'Rohit Sharma');
    assert.equal(stats.topScorer.runs, 10);
  });

  it('validates exactly 3 distinct grounded highlights and strips fabricated model text', () => {
    const match = { id: TEST_MATCH_ID, team_a: 'India', team_b: 'Australia' };
    const facts = buildCompletedInningsFacts({
      match,
      cycle: 1,
      innings: 1,
      currentBalls: buildTwentyOverBalls({}),
    });
    const registry = buildSummaryFactRegistry(facts);

    assert.equal(
      validateSummarySelection({ highlights: [{ category: 'batting', factIds: ['top_scorer'] }] }, registry).valid,
      false
    );
    assert.equal(
      validateSummarySelection(
        {
          highlights: [
            { category: 'batting', factIds: ['top_scorer'] },
            { category: 'batting', factIds: ['top_scorer'] },
            { category: 'bowling', factIds: ['leading_wicket_taker'] },
          ],
        },
        registry
      ).valid,
      false
    );
    assert.equal(
      validateSummarySelection(
        {
          highlights: [
            { category: 'batting', factIds: ['top_scorer'] },
            { category: 'bowling', factIds: ['fake_hat_trick'] },
            { category: 'scoring', factIds: ['innings_total'] },
          ],
        },
        registry
      ).valid,
      false
    );

    const validCheck = validateSummarySelection(
      {
        highlights: [
          { category: 'batting', factIds: ['top_scorer'], text: 'HALLUCINATED 999 RUNS' },
          { category: 'bowling', factIds: ['leading_wicket_taker'] },
          { category: 'momentum', factIds: ['highest_scoring_over'] },
        ],
      },
      registry
    );
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.value.length, 3);
    assert.ok(!validCheck.value[0].text.includes('999'));
    assert.ok(validCheck.value[0].text.includes(facts.topScorer.name));
  });

  it('ignores incomplete innings, persists 20-over & all-out summaries, and prevents duplicates', async () => {
    await insertBalls([makeBall({ seq: 1, over: 0, ballInOver: 1, runs: 4 })]);
    const incomplete = await ensureInningsSummary(TEST_MATCH_ID, 1, 1, { emitEvent: false });
    assert.equal(incomplete.created, false);
    assert.equal(incomplete.reason, 'not_completed');

    await pool.query('DELETE FROM balls WHERE match_id = $1', [TEST_MATCH_ID]);
    await insertBalls(buildTwentyOverBalls({ cycle: 1, innings: 1 }));

    setAiTestHandler(async () =>
      JSON.stringify({
        highlights: [
          { category: 'batting', factIds: ['top_scorer'] },
          { category: 'momentum', factIds: ['highest_scoring_over'] },
          { category: 'bowling', factIds: ['leading_wicket_taker'] },
        ],
      })
    );

    let eventsFired = 0;
    const listener = (sum) => {
      if (sum.match_id === TEST_MATCH_ID) eventsFired += 1;
    };
    ballEvents.on('innings_summary', listener);

    try {
      const [first, second] = await Promise.all([
        ensureInningsSummary(TEST_MATCH_ID, 1, 1),
        ensureInningsSummary(TEST_MATCH_ID, 1, 1),
      ]);
      const createdCount = [first, second].filter((r) => r.created).length;
      assert.equal(createdCount, 1);
      assert.equal(eventsFired, 1);
    } finally {
      ballEvents.off('innings_summary', listener);
    }

    const dbRows = await pool.query(
      'SELECT cycle, innings, source, provider, highlights FROM innings_summaries WHERE match_id = $1',
      [TEST_MATCH_ID]
    );
    assert.equal(dbRows.rows.length, 1);
    assert.equal(dbRows.rows[0].source, 'ai');
    assert.equal(dbRows.rows[0].provider, 'gemini');
    assert.equal(dbRows.rows[0].highlights.length, 3);

    // Cycle 2 all-out innings generates independently without mixing Cycle 1 balls.
    await insertBalls(buildAllOutBalls({ startSeq: 200, cycle: 2, innings: 1 }));
    const allOutRes = await ensureInningsSummary(TEST_MATCH_ID, 2, 1, { emitEvent: false });
    assert.equal(allOutRes.created, true);
    assert.equal(allOutRes.summary.cycle, 2);
    assert.equal(allOutRes.summary.wickets, 10);
    assert.equal(allOutRes.summary.runs, 1); // only the opening wide
  });

  it('detects successful 2nd-innings chase and computes exact wicket margin', async () => {
    await insertBalls(buildAllOutBalls({ startSeq: 1, cycle: 1, innings: 1 })); // 1/10 -> target 2
    await insertBalls([
      makeBall({ seq: 20, cycle: 1, innings: 2, over: 0, ballInOver: 1, runs: 4, batter: 'Mitchell Marsh', bowler: 'Jasprit Bumrah' }),
    ]);

    const chaseRes = await ensureInningsSummary(TEST_MATCH_ID, 1, 2, { emitEvent: false });
    assert.equal(chaseRes.created, true);
    assert.equal(chaseRes.summary.target, 2);
    assert.match(chaseRes.summary.result_text, /Australia won by 10 wickets/i);
    assert.equal(chaseRes.summary.highlights.length, 3);
  });

  it('fails over from malformed primary AI output to Cloudflare, and falls back deterministically when quota exhausted', async () => {
    process.env.AI_FALLBACK_ENABLED = 'true';
    process.env.AI_SUMMARY_PROVIDERS = 'gemini,cloudflare';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-account-test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-token-test';

    await insertBalls(buildTwentyOverBalls({ cycle: 1, innings: 1 }));

    const attempted = [];
    setAiTestHandler(async ({ provider }) => {
      attempted.push(provider);
      if (provider === 'gemini') {
        return JSON.stringify({
          highlights: [
            { category: 'batting', factIds: ['invented_stat'] },
            { category: 'scoring', factIds: ['innings_total'] },
            { category: 'scoring', factIds: ['run_rate'] },
          ],
        });
      }
      return JSON.stringify({
        highlights: [
          { category: 'batting', factIds: ['top_scorer'] },
          { category: 'momentum', factIds: ['highest_scoring_over'] },
          { category: 'result', factIds: ['target_set'] },
        ],
      });
    });

    const failoverRes = await ensureInningsSummary(TEST_MATCH_ID, 1, 1, {
      emitEvent: false,
      skipQuota: true,
    });
    assert.equal(failoverRes.created, true);
    assert.deepEqual(attempted, ['gemini', 'cloudflare']);
    assert.equal(failoverRes.summary.source, 'ai');
    assert.equal(failoverRes.summary.provider, 'cloudflare');

    // Now test both providers exhausted -> deterministic DB fallback.
    setAiTestHandler(null);
    await markProviderDailyExhausted({ provider: 'gemini', targetPool: pool });
    await markProviderDailyExhausted({ provider: 'cloudflare', targetPool: pool });

    await insertBalls(buildAllOutBalls({ startSeq: 200, cycle: 2, innings: 1 }));
    const fallbackRes = await ensureInningsSummary(TEST_MATCH_ID, 2, 1, {
      emitEvent: false,
      enforceQuota: true,
      targetPool: pool,
    });
    assert.equal(fallbackRes.created, true);
    assert.equal(fallbackRes.summary.source, 'fallback');
    assert.equal(fallbackRes.summary.provider, null);
    assert.equal(fallbackRes.summary.highlights.length, 3);
  });

  it('caps startup recovery to maxRecover latest missing summaries', async () => {
    await insertBalls(buildAllOutBalls({ startSeq: 1, cycle: 1, innings: 1 }));
    await insertBalls(buildAllOutBalls({ startSeq: 50, cycle: 2, innings: 1 }));
    await insertBalls(buildAllOutBalls({ startSeq: 100, cycle: 3, innings: 1 }));

    const recovered = await recoverMissingInningsSummaries(TEST_MATCH_ID, {
      maxRecover: 2,
      emitEvent: false,
    });
    assert.equal(recovered.length, 2);
    assert.deepEqual(
      recovered.map((r) => r.cycle).sort(),
      [2, 3]
    );

    // Second recovery skips already persisted cycles.
    const secondRun = await recoverMissingInningsSummaries(TEST_MATCH_ID, {
      maxRecover: 2,
      emitEvent: false,
    });
    assert.equal(secondRun.length, 1);
    assert.equal(secondRun[0].cycle, 1);
  });

  it('serves GET /api/matches/:id/innings-summaries with empty state, cycle filter, 400 and 404', async () => {
    const emptyRes = await createJsonResponse(`/api/matches/${TEST_MATCH_ID}/innings-summaries`, server);
    assert.equal(emptyRes.status, 200);
    const emptyData = await emptyRes.json();
    assert.equal(emptyData.latest, null);
    assert.deepEqual(emptyData.summaries, []);

    const badMatchRes = await createJsonResponse('/api/matches/does-not-exist/innings-summaries', server);
    assert.equal(badMatchRes.status, 404);

    const badCycleRes = await createJsonResponse(`/api/matches/${TEST_MATCH_ID}/innings-summaries?cycle=abc`, server);
    assert.equal(badCycleRes.status, 400);

    await insertBalls(buildAllOutBalls({ startSeq: 1, cycle: 1, innings: 1 }));
    await insertBalls(buildAllOutBalls({ startSeq: 50, cycle: 2, innings: 1 }));
    await ensureInningsSummary(TEST_MATCH_ID, 1, 1, { emitEvent: false });
    await ensureInningsSummary(TEST_MATCH_ID, 2, 1, { emitEvent: false });

    const filteredRes = await createJsonResponse(
      `/api/matches/${TEST_MATCH_ID}/innings-summaries?cycle=1`,
      server
    );
    assert.equal(filteredRes.status, 200);
    const filteredData = await filteredRes.json();
    assert.equal(filteredData.summaries.length, 1);
    assert.equal(filteredData.summaries[0].cycle, 1);
    assert.equal(filteredData.currentCycle, 2);
  });

  it('broadcasts innings_summary over WebSocket without advancing ball lastSeq', async () => {
    await insertBalls(buildAllOutBalls({ startSeq: 1, cycle: 1, innings: 1 }));

    const addr = server.address();
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=${TEST_MATCH_ID}&since=11`);
    const received = [];

    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });

    const summaryPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for innings_summary WS event')), 4000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        received.push(msg);
        if (msg.type === 'innings_summary') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    await ensureInningsSummary(TEST_MATCH_ID, 1, 1);
    const wsMsg = await summaryPromise;
    await waitForSummaryIdle();

    ws.close();

    assert.equal(wsMsg.type, 'innings_summary');
    assert.equal(wsMsg.matchId, TEST_MATCH_ID);
    assert.equal(wsMsg.cycle, 1);
    assert.equal(wsMsg.innings, 1);
    assert.equal(wsMsg.summary.highlights.length, 3);
    assert.equal(received.filter((m) => m.type === 'ball').length, 0);
  });
});

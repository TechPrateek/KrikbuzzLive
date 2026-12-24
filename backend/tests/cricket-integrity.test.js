process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres@127.0.0.1:5432/krikbuzz_test';
process.env.JWT_SECRET = 'phase6h-integrity-test-secret';
process.env.SIMULATOR_ENABLED = 'false';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/db');
const { runMigration } = require('../scripts/migrate');
const {
  TEAM_ROSTERS,
  getInningsRosters,
  advanceCreaseState,
  nextBall,
  insertSimulatedBalls,
  stopAllSimulators,
} = require('../src/services/simulator');
const { computeScorecard } = require('../src/services/scorecard');
const { getMatchFacts } = require('../src/services/matchFacts');
const {
  ensureInningsSummary,
  getInningsSummaries,
  resetInningsSummaryQueue,
  waitForSummaryIdle,
} = require('../src/services/inningsSummary');
const { askMatchQuestion, resetAskRateLimits } = require('../src/services/askMatch');

const TEST_MATCH_ID = 'integrity-test';

describe('Cricket data integrity audit: rosters, rotation, stats, and summaries', () => {
  const originalEnv = {
    AI_ENABLED: process.env.AI_ENABLED,
    COMMENTARY_ENABLED: process.env.COMMENTARY_ENABLED,
  };

  before(async () => {
    await runMigration(pool);
  });

  beforeEach(async () => {
    stopAllSimulators();
    resetInningsSummaryQueue();
    resetAskRateLimits();
    process.env.AI_ENABLED = 'false';
    process.env.COMMENTARY_ENABLED = 'false';

    await pool.query('DELETE FROM innings_summaries WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM balls WHERE match_id = $1', [TEST_MATCH_ID]);
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]);
    await pool.query(
      `INSERT INTO matches (id, team_a, team_b, status) VALUES ($1, 'India', 'Australia', 'live')`,
      [TEST_MATCH_ID]
    );
  });

  afterEach(() => {
    stopAllSimulators();
    resetInningsSummaryQueue();
    if (originalEnv.AI_ENABLED === undefined) delete process.env.AI_ENABLED;
    else process.env.AI_ENABLED = originalEnv.AI_ENABLED;
    if (originalEnv.COMMENTARY_ENABLED === undefined) delete process.env.COMMENTARY_ENABLED;
    else process.env.COMMENTARY_ENABLED = originalEnv.COMMENTARY_ENABLED;
  });

  after(async () => {
    await pool.query('DELETE FROM matches WHERE id = $1', [TEST_MATCH_ID]).catch(() => {});
    await pool.end();
  });

  it('assigns full 11-batter rosters and swaps teams accurately between innings 1 and innings 2', () => {
    assert.equal(TEAM_ROSTERS.India.batters.length, 11);
    assert.equal(TEAM_ROSTERS.Australia.batters.length, 11);

    const inn1 = getInningsRosters(1, 'India', 'Australia');
    assert.equal(inn1.battingTeam, 'India');
    assert.equal(inn1.bowlingTeam, 'Australia');
    assert.deepEqual(inn1.batters, TEAM_ROSTERS.India.batters);
    assert.deepEqual(inn1.bowlers, TEAM_ROSTERS.Australia.bowlers);

    const inn2 = getInningsRosters(2, 'India', 'Australia');
    assert.equal(inn2.battingTeam, 'Australia');
    assert.equal(inn2.bowlingTeam, 'India');
    assert.deepEqual(inn2.batters, TEAM_ROSTERS.Australia.batters);
    assert.deepEqual(inn2.bowlers, TEAM_ROSTERS.India.bowlers);
  });

  it('rotates striker correctly on odd runs, dots/boundaries, wickets, and over completion', () => {
    // Dot ball keeps strike
    assert.deepEqual(
      advanceCreaseState({ strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2, runs: 0, updatedLegalBalls: 1 }),
      { strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2 }
    );
    // Single mid-over swaps strike
    assert.deepEqual(
      advanceCreaseState({ strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2, runs: 1, updatedLegalBalls: 2 }),
      { strikerIndex: 1, nonStrikerIndex: 0, nextBatterIndex: 2 }
    );
    // Boundary (4/6) mid-over keeps strike
    assert.deepEqual(
      advanceCreaseState({ strikerIndex: 1, nonStrikerIndex: 0, nextBatterIndex: 2, runs: 6, updatedLegalBalls: 3 }),
      { strikerIndex: 1, nonStrikerIndex: 0, nextBatterIndex: 2 }
    );
    // Single on ball .6 swaps twice (single + over end) -> striker keeps strike for next over
    assert.deepEqual(
      advanceCreaseState({ strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2, runs: 1, updatedLegalBalls: 6 }),
      { strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2 }
    );
    // Dot on ball .6 swaps ends -> non-striker faces next over
    assert.deepEqual(
      advanceCreaseState({ strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2, runs: 0, updatedLegalBalls: 12 }),
      { strikerIndex: 1, nonStrikerIndex: 0, nextBatterIndex: 2 }
    );
    // Wide ball never swaps strike or advances over
    assert.deepEqual(
      advanceCreaseState({
        strikerIndex: 0,
        nonStrikerIndex: 1,
        nextBatterIndex: 2,
        runs: 0,
        extraType: 'wide',
        extraRuns: 1,
        isLegal: false,
        updatedLegalBalls: 5,
      }),
      { strikerIndex: 0, nonStrikerIndex: 1, nextBatterIndex: 2 }
    );
    // Wicket mid-over brings in next unseen batter
    assert.deepEqual(
      advanceCreaseState({
        strikerIndex: 0,
        nonStrikerIndex: 1,
        nextBatterIndex: 2,
        isWicket: true,
        updatedLegalBalls: 4,
        updatedWickets: 1,
      }),
      { strikerIndex: 2, nonStrikerIndex: 1, nextBatterIndex: 3 }
    );
    // Wicket on ball .6 brings in new batter, then swaps them to non-striker
    assert.deepEqual(
      advanceCreaseState({
        strikerIndex: 2,
        nonStrikerIndex: 1,
        nextBatterIndex: 3,
        isWicket: true,
        updatedLegalBalls: 6,
        updatedWickets: 2,
      }),
      { strikerIndex: 1, nonStrikerIndex: 3, nextBatterIndex: 4 }
    );
  });

  it('never dismisses the same batter twice across 10 wickets and keeps every ball in the correct team roster', () => {
    const originalRandom = Math.random;
    // Force wickets (roll = 0.99) for all 10 deliveries in innings 1, then innings 2.
    Math.random = () => 0.99;
    try {
      let state = {
        matchId: TEST_MATCH_ID,
        teamA: 'India',
        teamB: 'Australia',
        seq: 0,
        cycle: 1,
        innings: 1,
        legalBalls: 0,
        wickets: 0,
        runs: 0,
        target: null,
        strikerIndex: 0,
        nonStrikerIndex: 1,
        nextBatterIndex: 2,
      };

      const inn1Dismissed = new Set();
      for (let i = 0; i < 10; i += 1) {
        const out = nextBall(state);
        assert.ok(TEAM_ROSTERS.India.batters.includes(out.ball.batter));
        assert.ok(TEAM_ROSTERS.Australia.bowlers.includes(out.ball.bowler));
        assert.equal(inn1Dismissed.has(out.ball.batter), false);
        inn1Dismissed.add(out.ball.batter);
        state = out.nextState;
      }
      assert.equal(state.innings, 2);
      assert.equal(state.target, 1);

      const inn2Dismissed = new Set();
      for (let i = 0; i < 10; i += 1) {
        const out = nextBall(state);
        assert.ok(TEAM_ROSTERS.Australia.batters.includes(out.ball.batter));
        assert.ok(TEAM_ROSTERS.India.bowlers.includes(out.ball.bowler));
        assert.equal(inn2Dismissed.has(out.ball.batter), false);
        inn2Dismissed.add(out.ball.batter);
        state = out.nextState;
      }
      assert.equal(state.cycle, 2);
      assert.equal(state.innings, 1);
    } finally {
      Math.random = originalRandom;
    }
  });

  it('keeps scorecard, matchFacts, Ask the Match, and innings summaries aligned across both innings and restart recovery', async () => {
    // Play a full simulated cycle with realistic runs/wickets/extras.
    let balls = [];
    for (let safety = 0; safety < 350; safety += 1) {
      const [ball] = await insertSimulatedBalls(TEST_MATCH_ID, 1);
      balls.push(ball);
      if (ball.cycle === 2) {
        break;
      }
    }

    const cycle1Inn1 = balls.filter((b) => b.cycle === 1 && b.innings === 1);
    const cycle1Inn2 = balls.filter((b) => b.cycle === 1 && b.innings === 2);
    assert.ok(cycle1Inn1.length >= 10);
    assert.ok(cycle1Inn2.length >= 1);

    for (const b of cycle1Inn1) {
      assert.ok(TEAM_ROSTERS.India.batters.includes(b.batter), `Unexpected inn1 batter: ${b.batter}`);
      assert.ok(TEAM_ROSTERS.Australia.bowlers.includes(b.bowler), `Unexpected inn1 bowler: ${b.bowler}`);
    }
    for (const b of cycle1Inn2) {
      assert.ok(TEAM_ROSTERS.Australia.batters.includes(b.batter), `Unexpected inn2 batter: ${b.batter}`);
      assert.ok(TEAM_ROSTERS.India.bowlers.includes(b.bowler), `Unexpected inn2 bowler: ${b.bowler}`);
    }

    await waitForSummaryIdle();
    await ensureInningsSummary(TEST_MATCH_ID, 1, 1, { emitEvent: false });
    await ensureInningsSummary(TEST_MATCH_ID, 1, 2, { emitEvent: false });
    const persistedSummaries = await getInningsSummaries(TEST_MATCH_ID, { cycle: 1, limit: 4 });
    const sum1Row = persistedSummaries.find((s) => Number(s.innings) === 1);
    const sum2Row = persistedSummaries.find((s) => Number(s.innings) === 2);
    assert.ok(sum1Row, 'Expected persisted summary for cycle 1 innings 1');
    assert.ok(sum2Row, 'Expected persisted summary for cycle 1 innings 2');
    assert.equal(sum1Row.batting_team, 'India');
    assert.equal(sum1Row.bowling_team, 'Australia');
    assert.equal(sum2Row.batting_team, 'Australia');
    assert.equal(sum2Row.bowling_team, 'India');

    const sc1 = computeScorecard(cycle1Inn1, 1);
    const sc2 = computeScorecard(cycle1Inn2, 2);
    assert.equal(sum1Row.runs, sc1.runs);
    assert.equal(sum2Row.runs, sc2.runs);
    assert.equal(sum2Row.target, sc1.runs + 1);

    if (sc1.topScorer) {
      assert.ok(TEAM_ROSTERS.India.batters.includes(sc1.topScorer.name));
    }
    if (sc2.topScorer) {
      assert.ok(TEAM_ROSTERS.Australia.batters.includes(sc2.topScorer.name));
    }
    const inn1WicketHighlight = sum1Row.highlights.find((h) => h.category === 'bowling');
    if (inn1WicketHighlight) {
      assert.ok(
        TEAM_ROSTERS.Australia.bowlers.some((name) => inn1WicketHighlight.text.includes(name))
      );
    }
    const inn2WicketHighlight = sum2Row.highlights.find((h) => h.category === 'bowling');
    if (inn2WicketHighlight) {
      assert.ok(
        TEAM_ROSTERS.India.bowlers.some((name) => inn2WicketHighlight.text.includes(name))
      );
    }

    // Clear in-memory state to simulate server restart during cycle 2 innings 1.
    stopAllSimulators();
    const [resumedBall] = await insertSimulatedBalls(TEST_MATCH_ID, 1);
    assert.equal(resumedBall.cycle, 2);
    assert.equal(resumedBall.innings, 1);
    assert.ok(TEAM_ROSTERS.India.batters.includes(resumedBall.batter));
    assert.ok(TEAM_ROSTERS.Australia.bowlers.includes(resumedBall.bowler));

    const facts = await getMatchFacts(TEST_MATCH_ID);
    const askRes = await askMatchQuestion({
      matchId: TEST_MATCH_ID,
      question: 'What is the current score?',
      clientKey: 'integrity-client',
    });
    assert.ok(askRes.answer.includes(`${facts.score.runs}/${facts.score.wickets}`));
  });
});

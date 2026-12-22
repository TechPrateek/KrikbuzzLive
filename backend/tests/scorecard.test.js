const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeScorecard } = require('../src/services/scorecard');

describe('computeScorecard', () => {
  it('returns zeroed scorecard and 0 run rate when there are no balls', () => {
    const result = computeScorecard([], 1);

    assert.deepEqual(result, {
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
      topScorer: null,
    });
  });

  it('does not count wide or noball as legal balls', () => {
    const balls = [
      { innings: 1, batter: 'Rohit Sharma', runs: 0, extra_type: 'wide', extra_runs: 1, is_legal: false, is_wicket: false },
      { innings: 1, batter: 'Rohit Sharma', runs: 0, extra_type: 'noball', extra_runs: 1, is_legal: false, is_wicket: false },
      { innings: 1, batter: 'Rohit Sharma', runs: 4, extra_type: null, extra_runs: 0, is_legal: true, is_wicket: false },
    ];

    const result = computeScorecard(balls, 1);

    assert.equal(result.legalBalls, 1);
    assert.equal(result.overs, '0.1');
    assert.equal(result.runs, 6);
  });

  it('formats overs as 1.0 for 6 legal balls and 1.1 for 7 legal balls', () => {
    const sixBalls = Array.from({ length: 6 }, () => ({
      innings: 1,
      batter: 'Virat Kohli',
      runs: 1,
      extra_type: null,
      extra_runs: 0,
      is_legal: true,
      is_wicket: false,
    }));

    const atSix = computeScorecard(sixBalls, 1);
    assert.equal(atSix.legalBalls, 6);
    assert.equal(atSix.overs, '1.0');
    assert.equal(atSix.runRate, 6);

    const sevenBalls = [
      ...sixBalls,
      {
        innings: 1,
        batter: 'Virat Kohli',
        runs: 2,
        extra_type: null,
        extra_runs: 0,
        is_legal: true,
        is_wicket: false,
      },
    ];

    const atSeven = computeScorecard(sevenBalls, 1);
    assert.equal(atSeven.legalBalls, 7);
    assert.equal(atSeven.overs, '1.1');
    assert.equal(atSeven.runRate, 6.86);
  });

  it('counts wickets accurately and ignores other innings', () => {
    const balls = [
      { innings: 1, batter: 'Rohit Sharma', runs: 0, extra_runs: 0, is_legal: true, is_wicket: true },
      { innings: 1, batter: 'Shubman Gill', runs: 4, extra_runs: 0, is_legal: true, is_wicket: false },
      { innings: 1, batter: 'Shubman Gill', runs: 0, extra_runs: 0, is_legal: true, is_wicket: true },
      { innings: 2, batter: 'Virat Kohli', runs: 6, extra_runs: 0, is_legal: true, is_wicket: true },
    ];

    const result = computeScorecard(balls, 1);

    assert.equal(result.wickets, 2);
    assert.equal(result.runs, 4);
    assert.equal(result.legalBalls, 3);
    assert.equal(result.overs, '0.3');
  });

  it('adds extras to team runs without crediting batter topScorer', () => {
    const balls = [
      { innings: 1, batter: 'Rohit Sharma', runs: 2, extra_type: null, extra_runs: 0, is_legal: true, is_wicket: false },
      { innings: 1, batter: 'Virat Kohli', runs: 0, extra_type: 'wide', extra_runs: 5, is_legal: false, is_wicket: false },
      { innings: 1, batter: 'Virat Kohli', runs: 1, extra_type: 'bye', extra_runs: 4, is_legal: true, is_wicket: false },
    ];

    const result = computeScorecard(balls, 1);

    assert.equal(result.runs, 12);
    assert.equal(result.legalBalls, 2);
    assert.deepEqual(result.topScorer, { name: 'Rohit Sharma', runs: 2 });
  });
});

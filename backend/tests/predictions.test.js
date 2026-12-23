const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  getBucketForRuns,
  computePredictionPoints,
  evaluateOverBalls,
  sortLeaderboard,
} = require('../src/services/predictions');

describe('prediction scoring pure logic', () => {
  it('maps total runs to exact buckets', () => {
    assert.equal(getBucketForRuns(0), '0-5');
    assert.equal(getBucketForRuns(5), '0-5');
    assert.equal(getBucketForRuns(6), '6-10');
    assert.equal(getBucketForRuns(10), '6-10');
    assert.equal(getBucketForRuns(11), '11+');
    assert.equal(getBucketForRuns(24), '11+');
  });

  it('awards 10 for exact match, 3 for adjacent, and 0 for opposite bucket', () => {
    // Exact matches
    assert.equal(computePredictionPoints('0-5', 4), 10);
    assert.equal(computePredictionPoints('6-10', 8), 10);
    assert.equal(computePredictionPoints('11+', 15), 10);

    // Adjacent matches
    assert.equal(computePredictionPoints('0-5', 7), 3);
    assert.equal(computePredictionPoints('6-10', 3), 3);
    assert.equal(computePredictionPoints('6-10', 12), 3);
    assert.equal(computePredictionPoints('11+', 9), 3);

    // Wrong non-adjacent matches
    assert.equal(computePredictionPoints('0-5', 11), 0);
    assert.equal(computePredictionPoints('11+', 0), 0);
  });

  it('counts wide and noball runs toward totalRuns without counting them as legal balls', () => {
    const balls = [
      { runs: 0, extra_type: 'wide', extra_runs: 1, is_legal: false },
      { runs: 4, extra_type: 'noball', extra_runs: 1, is_legal: false },
      { runs: 1, extra_type: null, extra_runs: 0, is_legal: true },
      { runs: 0, extra_type: null, extra_runs: 0, is_legal: true },
      { runs: 2, extra_type: null, extra_runs: 0, is_legal: true },
      { runs: 1, extra_type: null, extra_runs: 0, is_legal: true },
      { runs: 0, extra_type: null, extra_runs: 0, is_legal: true },
    ];

    // Only 5 legal balls bowled so far -> over is NOT complete yet, even though 7 deliveries happened.
    const partial = evaluateOverBalls(balls);
    assert.equal(partial.legalBalls, 5);
    assert.equal(partial.totalRuns, 10);
    assert.equal(partial.isComplete, false);

    // 6th legal ball completes the over; totalRuns includes wide + noball extras (10 + 2 = 12 -> '11+').
    const complete = evaluateOverBalls([
      ...balls,
      { runs: 2, extra_type: null, extra_runs: 0, is_legal: true },
    ]);
    assert.equal(complete.legalBalls, 6);
    assert.equal(complete.totalRuns, 12);
    assert.equal(complete.isComplete, true);
    assert.equal(computePredictionPoints('11+', complete.totalRuns), 10);
  });

  it('sorts leaderboard by totalPoints desc, correctPredictions desc, name asc, userId asc', () => {
    const ranked = sortLeaderboard([
      { userId: 5, name: 'Zoya', totalPoints: 13, correctPredictions: 1, totalScoredPredictions: 2 },
      { userId: 3, name: 'Aarav', totalPoints: 13, correctPredictions: 1, totalScoredPredictions: 2 },
      { userId: 2, name: 'Aarav', totalPoints: 13, correctPredictions: 1, totalScoredPredictions: 3 },
      { userId: 4, name: 'Meera', totalPoints: 13, correctPredictions: 2, totalScoredPredictions: 3 },
      { userId: 1, name: 'Kabir', totalPoints: 20, correctPredictions: 2, totalScoredPredictions: 2 },
    ]);

    assert.deepEqual(
      ranked.map((r) => ({ rank: r.rank, userId: r.userId, name: r.name })),
      [
        { rank: 1, userId: 1, name: 'Kabir' },
        { rank: 2, userId: 4, name: 'Meera' },
        { rank: 3, userId: 2, name: 'Aarav' },
        { rank: 4, userId: 3, name: 'Aarav' },
        { rank: 5, userId: 5, name: 'Zoya' },
      ]
    );
  });
});

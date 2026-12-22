// Pure scorecard calculation so both API endpoints and unit tests share one source of truth.
function computeScorecard(balls, innings) {
  const inningsBalls = (balls || []).filter((ball) => ball.innings === innings);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  const batterRuns = new Map();

  for (const ball of inningsBalls) {
    const batRuns = Number(ball.runs || 0);
    const extraRuns = Number(ball.extra_runs || 0);
    runs += batRuns + extraRuns;

    if (ball.is_wicket) {
      wickets += 1;
    }

    // Wides and noballs add runs but must be re-bowled, so they do not advance overs.
    const isIllegalExtra = ball.extra_type === 'wide' || ball.extra_type === 'noball';
    const isLegal = ball.is_legal !== false && !isIllegalExtra;
    if (isLegal) {
      legalBalls += 1;
    }

    if (ball.batter) {
      // Extras belong to the team total, not to the batter's individual score.
      batterRuns.set(ball.batter, (batterRuns.get(ball.batter) || 0) + batRuns);
    }
  }

  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInCurrentOver = legalBalls % 6;
  const overs = `${completedOvers}.${ballsInCurrentOver}`;

  const runRate =
    legalBalls === 0 ? 0 : Number((runs / (legalBalls / 6)).toFixed(2));

  let topScorer = null;
  for (const [name, score] of batterRuns.entries()) {
    if (!topScorer || score > topScorer.runs) {
      topScorer = { name, runs: score };
    }
  }

  return {
    innings,
    runs,
    wickets,
    legalBalls,
    overs,
    runRate,
    topScorer,
  };
}

module.exports = { computeScorecard };

const pool = require('../db');
const { computeScorecard } = require('./scorecard');

const MAX_OVERS = 20;
const MAX_LEGAL_BALLS = MAX_OVERS * 6;
const MAX_WICKETS = 10;

function isLegalDelivery(ball) {
  const isIllegalExtra = ball.extra_type === 'wide' || ball.extra_type === 'noball';
  return ball.is_legal !== false && !isIllegalExtra;
}

function formatDeliveryShort(ball) {
  if (ball.is_wicket) return 'W';
  if (ball.extra_type === 'wide') {
    const total = Number(ball.extra_runs || 1) + Number(ball.runs || 0);
    return total > 1 ? `${total}Wd` : 'Wd';
  }
  if (ball.extra_type === 'noball') {
    const bat = Number(ball.runs || 0);
    return bat > 0 ? `Nb+${bat}` : 'Nb';
  }
  if (ball.extra_type === 'bye') return `${Number(ball.extra_runs || 0)}B`;
  if (ball.extra_type === 'legbye') return `${Number(ball.extra_runs || 0)}Lb`;
  return String(Number(ball.runs || 0));
}

// Compute every match statistic deterministically from one single-cycle delivery list.
function buildMatchFactsFromData({ match, balls }) {
  const orderedBalls = [...(balls || [])].sort((a, b) => Number(a.seq) - Number(b.seq));
  const hasDeliveries = orderedBalls.length > 0;
  const cycle = hasDeliveries ? Number(orderedBalls[0].cycle || 1) : 1;
  const latestSeq = hasDeliveries ? Number(orderedBalls[orderedBalls.length - 1].seq) : 0;

  const hasInnings2 = orderedBalls.some((b) => Number(b.innings) === 2);
  const currentInnings = hasInnings2 ? 2 : 1;

  const scorecard1 = computeScorecard(orderedBalls, 1);
  const scorecard2 = computeScorecard(orderedBalls, 2);
  const currentScorecard = currentInnings === 1 ? scorecard1 : scorecard2;

  const battingTeam = currentInnings === 1 ? match.team_a : match.team_b;
  const bowlingTeam = currentInnings === 1 ? match.team_b : match.team_a;

  const currentInningsBalls = orderedBalls.filter(
    (b) => Number(b.innings) === currentInnings
  );

  // Batter-wise statistics (extras never count toward individual batter runs).
  const batterMap = new Map();
  let totalFours = 0;
  let totalSixes = 0;

  // Bowler-wise statistics supported by stored deliveries.
  const bowlerMap = new Map();

  // Extras breakdown for the current innings.
  const extras = {
    total: 0,
    wides: 0,
    wideCount: 0,
    noballs: 0,
    noballCount: 0,
    byes: 0,
    legbyes: 0,
  };

  // Group deliveries by 0-indexed over number to inspect the last completed over.
  const overMap = new Map();

  for (const ball of currentInningsBalls) {
    const batRuns = Number(ball.runs || 0);
    const extraRuns = Number(ball.extra_runs || 0);
    const totalBallRuns = batRuns + extraRuns;
    const legal = isLegalDelivery(ball);

    if (ball.batter) {
      if (!batterMap.has(ball.batter)) {
        batterMap.set(ball.batter, {
          name: ball.batter,
          runs: 0,
          fours: 0,
          sixes: 0,
          ballsFaced: 0,
          out: false,
        });
      }
      const batterEntry = batterMap.get(ball.batter);
      batterEntry.runs += batRuns;
      if (batRuns === 4) {
        batterEntry.fours += 1;
        totalFours += 1;
      } else if (batRuns === 6) {
        batterEntry.sixes += 1;
        totalSixes += 1;
      }
      if (ball.extra_type !== 'wide') {
        batterEntry.ballsFaced += 1;
      }
      if (ball.is_wicket) {
        batterEntry.out = true;
      }
    }

    if (ball.bowler) {
      if (!bowlerMap.has(ball.bowler)) {
        bowlerMap.set(ball.bowler, {
          name: ball.bowler,
          runsConceded: 0,
          wickets: 0,
          legalBalls: 0,
          wides: 0,
          noballs: 0,
        });
      }
      const bowlerEntry = bowlerMap.get(ball.bowler);
      // Byes and leg-byes add to team extras but are not charged against the bowler.
      const bowlerExtra =
        ball.extra_type === 'wide' || ball.extra_type === 'noball' ? extraRuns : 0;
      bowlerEntry.runsConceded += batRuns + bowlerExtra;
      if (ball.is_wicket) bowlerEntry.wickets += 1;
      if (legal) bowlerEntry.legalBalls += 1;
      if (ball.extra_type === 'wide') bowlerEntry.wides += 1;
      if (ball.extra_type === 'noball') bowlerEntry.noballs += 1;
    }

    extras.total += extraRuns;
    if (ball.extra_type === 'wide') {
      extras.wides += extraRuns;
      extras.wideCount += 1;
    } else if (ball.extra_type === 'noball') {
      extras.noballs += extraRuns;
      extras.noballCount += 1;
    } else if (ball.extra_type === 'bye') {
      extras.byes += extraRuns;
    } else if (ball.extra_type === 'legbye') {
      extras.legbyes += extraRuns;
    }

    const overIdx = Number(ball.over);
    if (!overMap.has(overIdx)) {
      overMap.set(overIdx, {
        overIndex: overIdx,
        overNumber: overIdx + 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        fours: 0,
        sixes: 0,
        extras: 0,
        bowlers: new Set(),
        deliveries: [],
      });
    }
    const overEntry = overMap.get(overIdx);
    overEntry.runs += totalBallRuns;
    if (ball.is_wicket) overEntry.wickets += 1;
    if (legal) overEntry.legalBalls += 1;
    if (batRuns === 4) overEntry.fours += 1;
    if (batRuns === 6) overEntry.sixes += 1;
    overEntry.extras += extraRuns;
    if (ball.bowler) overEntry.bowlers.add(ball.bowler);
    overEntry.deliveries.push(formatDeliveryShort(ball));
  }

  const batterStats = Array.from(batterMap.values()).sort((a, b) => b.runs - a.runs);
  const bowlerStats = Array.from(bowlerMap.values()).map((b) => ({
    ...b,
    overs: `${Math.floor(b.legalBalls / 6)}.${b.legalBalls % 6}`,
  }));

  const oversList = Array.from(overMap.values()).sort((a, b) => a.overIndex - b.overIndex);
  const completedOversList = oversList.filter((o) => o.legalBalls >= 6);
  const rawLastCompleted =
    completedOversList.length > 0 ? completedOversList[completedOversList.length - 1] : null;
  const lastCompletedOver = rawLastCompleted
    ? {
        overIndex: rawLastCompleted.overIndex,
        overNumber: rawLastCompleted.overNumber,
        runs: rawLastCompleted.runs,
        wickets: rawLastCompleted.wickets,
        legalBalls: rawLastCompleted.legalBalls,
        fours: rawLastCompleted.fours,
        sixes: rawLastCompleted.sixes,
        extras: rawLastCompleted.extras,
        bowlers: Array.from(rawLastCompleted.bowlers),
        deliveries: rawLastCompleted.deliveries,
      }
    : null;

  const rawLatestOver = oversList.length > 0 ? oversList[oversList.length - 1] : null;
  const currentOver = rawLatestOver
    ? {
        overIndex: rawLatestOver.overIndex,
        overNumber: rawLatestOver.overNumber,
        runs: rawLatestOver.runs,
        wickets: rawLatestOver.wickets,
        legalBalls: rawLatestOver.legalBalls,
        bowlers: Array.from(rawLatestOver.bowlers),
        deliveries: rawLatestOver.deliveries,
      }
    : null;

  const recentDeliveries = currentInningsBalls.slice(-6).map((b) => ({
    seq: Number(b.seq),
    over: Number(b.over),
    overNumber: Number(b.over) + 1,
    ballInOver: Number(b.ball_in_over),
    batter: b.batter,
    bowler: b.bowler,
    runs: Number(b.runs || 0),
    extraType: b.extra_type || null,
    extraRuns: Number(b.extra_runs || 0),
    isWicket: Boolean(b.is_wicket),
    isLegal: isLegalDelivery(b),
    summary: formatDeliveryShort(b),
  }));

  const latestDelivery =
    recentDeliveries.length > 0 ? recentDeliveries[recentDeliveries.length - 1] : null;

  const previousInnings =
    currentInnings === 2
      ? {
          innings: 1,
          team: match.team_a,
          runs: scorecard1.runs,
          wickets: scorecard1.wickets,
          legalBalls: scorecard1.legalBalls,
          overs: scorecard1.overs,
          runRate: scorecard1.runRate,
        }
      : null;

  const target = currentInnings === 2 ? scorecard1.runs + 1 : null;
  const requiredRuns =
    currentInnings === 2 ? Math.max(0, target - scorecard2.runs) : null;
  const targetAchieved = currentInnings === 2 ? scorecard2.runs >= target : false;
  const remainingLegalBalls = Math.max(0, MAX_LEGAL_BALLS - currentScorecard.legalBalls);
  const inningsFinished =
    currentScorecard.legalBalls >= MAX_LEGAL_BALLS ||
    currentScorecard.wickets >= MAX_WICKETS ||
    targetAchieved;

  return {
    match: {
      id: match.id,
      teamA: match.team_a,
      teamB: match.team_b,
      status: match.status,
    },
    hasDeliveries,
    cycle,
    latestSeq,
    currentInnings,
    battingTeam,
    bowlingTeam,
    score: {
      runs: currentScorecard.runs,
      wickets: currentScorecard.wickets,
      legalBalls: currentScorecard.legalBalls,
      overs: currentScorecard.overs,
      completedOvers: Math.floor(currentScorecard.legalBalls / 6),
      runRate: currentScorecard.runRate,
    },
    topScorer: currentScorecard.topScorer,
    batterStats,
    boundaries: {
      fours: totalFours,
      sixes: totalSixes,
      total: totalFours + totalSixes,
    },
    bowlerStats,
    extras,
    lastCompletedOver,
    currentOver,
    recentDeliveries,
    latestDelivery,
    previousInnings,
    target,
    requiredRuns,
    targetAchieved,
    remainingLegalBalls,
    inningsFinished,
    scorecards: {
      1: scorecard1,
      2: scorecard2,
    },
  };
}

// Fetch a consistent single-cycle snapshot of match data inside a read-only transaction.
async function getMatchFacts(matchId, targetPool = pool) {
  const client = await targetPool.connect();
  try {
    // REPEATABLE READ guarantees match, MAX(cycle), and balls read one consistent snapshot.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const matchRes = await client.query(
      'SELECT id, team_a, team_b, status FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rows.length === 0) {
      await client.query('COMMIT');
      return null;
    }

    const cycleRes = await client.query(
      'SELECT COALESCE(MAX(cycle), 1)::int AS current_cycle FROM balls WHERE match_id = $1',
      [matchId]
    );
    const currentCycle = cycleRes.rows[0].current_cycle;

    const ballsRes = await client.query(
      `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
              batter, bowler, runs, extra_type, extra_runs,
              is_wicket, is_legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, currentCycle]
    );

    await client.query('COMMIT');

    return buildMatchFactsFromData({
      match: matchRes.rows[0],
      balls: ballsRes.rows,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  buildMatchFactsFromData,
  getMatchFacts,
};

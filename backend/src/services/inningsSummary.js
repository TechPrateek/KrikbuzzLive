const pool = require('../db');
const { computeScorecard } = require('./scorecard');
const { ballEvents } = require('./simulator');
const { requestCompletionWithMeta, parseProviderList } = (() => {
  const ai = require('./ai');
  return {
    requestCompletionWithMeta: ai.requestCompletionWithMeta,
    parseProviderList: (raw) => {
      if (!raw || typeof raw !== 'string') return null;
      const list = raw
        .split(',')
        .map((p) => p.trim().toLowerCase())
        .filter((p) => p === 'gemini' || p === 'cloudflare' || p === 'groq');
      return list.length > 0 ? list : null;
    },
  };
})();

const MAX_OVERS = 20;
const MAX_LEGAL_BALLS = MAX_OVERS * 6;
const MAX_WICKETS = 10;
const MAX_SUMMARY_QUEUE = 10;
const DEFAULT_MAX_RECOVER = 2;

const ALLOWED_HIGHLIGHT_CATEGORIES = new Set([
  'scoring',
  'batting',
  'bowling',
  'extras',
  'momentum',
  'result',
]);

// Priority order when AI is unavailable or returns invalid highlight selections.
const FALLBACK_FACT_PRIORITY = [
  'match_result',
  'top_scorer',
  'leading_wicket_taker',
  'highest_scoring_over',
  'boundaries',
  'innings_total',
  'target_set',
  'run_rate',
  'extras',
];

const inFlightKeys = new Set();
const pendingQueue = [];
const queuedKeys = new Set();
let activeWorker = false;
let idleWaiters = [];

function notifyIdleIfEmpty() {
  if (!activeWorker && pendingQueue.length === 0) {
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}

function waitForSummaryIdle() {
  if (!activeWorker && pendingQueue.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

function resetInningsSummaryQueue() {
  pendingQueue.length = 0;
  queuedKeys.clear();
  inFlightKeys.clear();
}

function isLegalDelivery(ball) {
  const isIllegalExtra = ball.extra_type === 'wide' || ball.extra_type === 'noball';
  return ball.is_legal !== false && !isIllegalExtra;
}

// Detect innings completion for 20 overs, all-out, or successful 2nd-innings chase.
function isInningsCompleted(scorecard, { innings, target = null } = {}) {
  if (!scorecard) {
    return { completed: false, reason: null };
  }
  if (innings === 2 && target !== null && scorecard.runs >= target) {
    return { completed: true, reason: 'target_achieved' };
  }
  if (scorecard.wickets >= MAX_WICKETS) {
    return { completed: true, reason: 'all_out' };
  }
  if (scorecard.legalBalls >= MAX_LEGAL_BALLS) {
    return { completed: true, reason: 'overs_completed' };
  }
  return { completed: false, reason: null };
}

function buildResultText({ innings, battingTeam, bowlingTeam, runs, wickets, previousInnings, target }) {
  if (innings !== 2 || target === null || !previousInnings) {
    return null;
  }
  if (runs >= target) {
    const wicketsInHand = Math.max(0, MAX_WICKETS - wickets);
    if (wicketsInHand > 0) {
      return `${battingTeam} won by ${wicketsInHand} wicket${wicketsInHand === 1 ? '' : 's'} (chasing ${target})`;
    }
    return `${battingTeam} reached the target of ${target}`;
  }
  if (runs === target - 1) {
    return `Match tied (${battingTeam} ${runs}/${wickets}, ${bowlingTeam} ${previousInnings.runs}/${previousInnings.wickets})`;
  }
  const margin = target - 1 - runs;
  return `${bowlingTeam} won by ${margin} run${margin === 1 ? '' : 's'}`;
}

// Build verified completed-innings facts purely in JavaScript from one exact (cycle, innings) snapshot.
function buildCompletedInningsFacts({ match, cycle, innings, currentBalls, previousBalls = [] }) {
  const orderedCurrent = [...(currentBalls || [])].sort((a, b) => Number(a.seq) - Number(b.seq));
  const orderedPrev = [...(previousBalls || [])].sort((a, b) => Number(a.seq) - Number(b.seq));

  const scorecard = computeScorecard(orderedCurrent, innings);
  const battingTeam = innings === 1 ? match.team_a : match.team_b;
  const bowlingTeam = innings === 1 ? match.team_b : match.team_a;

  const previousScorecard = innings === 2 ? computeScorecard(orderedPrev, 1) : null;
  const previousInnings =
    innings === 2 && previousScorecard && orderedPrev.length > 0
      ? {
          innings: 1,
          team: match.team_a,
          runs: previousScorecard.runs,
          wickets: previousScorecard.wickets,
          overs: previousScorecard.overs,
          legalBalls: previousScorecard.legalBalls,
        }
      : null;

  const target = previousInnings ? previousInnings.runs + 1 : null;
  const completion = isInningsCompleted(scorecard, { innings, target });

  const batterMap = new Map();
  const bowlerMap = new Map();
  const overMap = new Map();

  let totalFours = 0;
  let totalSixes = 0;
  const extras = {
    total: 0,
    wides: 0,
    wideCount: 0,
    noballs: 0,
    noballCount: 0,
    byes: 0,
    legbyes: 0,
  };

  for (const ball of orderedCurrent) {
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
        });
      }
      const batter = batterMap.get(ball.batter);
      batter.runs += batRuns;
      if (batRuns === 4) {
        batter.fours += 1;
        totalFours += 1;
      } else if (batRuns === 6) {
        batter.sixes += 1;
        totalSixes += 1;
      }
      if (ball.extra_type !== 'wide') {
        batter.ballsFaced += 1;
      }
    }

    if (ball.bowler) {
      if (!bowlerMap.has(ball.bowler)) {
        bowlerMap.set(ball.bowler, {
          name: ball.bowler,
          wickets: 0,
          runsConceded: 0,
          legalBalls: 0,
        });
      }
      const bowler = bowlerMap.get(ball.bowler);
      // Byes and leg-byes belong to extras, not to the bowler's conceded total.
      const bowlerExtra =
        ball.extra_type === 'wide' || ball.extra_type === 'noball' ? extraRuns : 0;
      bowler.runsConceded += batRuns + bowlerExtra;
      if (ball.is_wicket) bowler.wickets += 1;
      if (legal) bowler.legalBalls += 1;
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

    const overIndex = Number(ball.over);
    if (!overMap.has(overIndex)) {
      overMap.set(overIndex, {
        overIndex,
        overNumber: overIndex + 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        bowlers: new Set(),
      });
    }
    const overEntry = overMap.get(overIndex);
    overEntry.runs += totalBallRuns;
    if (ball.is_wicket) overEntry.wickets += 1;
    if (legal) overEntry.legalBalls += 1;
    if (ball.bowler) overEntry.bowlers.add(ball.bowler);
  }

  let topScorer = null;
  if (scorecard.topScorer && scorecard.topScorer.runs > 0) {
    const detailed = batterMap.get(scorecard.topScorer.name);
    topScorer = {
      name: scorecard.topScorer.name,
      runs: scorecard.topScorer.runs,
      fours: detailed ? detailed.fours : 0,
      sixes: detailed ? detailed.sixes : 0,
      ballsFaced: detailed ? detailed.ballsFaced : 0,
    };
  }

  const bowlers = Array.from(bowlerMap.values())
    .map((b) => ({
      ...b,
      overs: `${Math.floor(b.legalBalls / 6)}.${b.legalBalls % 6}`,
    }))
    .sort((a, b) => {
      if (b.wickets !== a.wickets) return b.wickets - a.wickets;
      if (a.runsConceded !== b.runsConceded) return a.runsConceded - b.runsConceded;
      return a.name.localeCompare(b.name);
    });

  const leadingWicketTaker = bowlers.length > 0 && bowlers[0].wickets > 0 ? bowlers[0] : null;

  const oversList = Array.from(overMap.values()).sort((a, b) => {
    if (b.runs !== a.runs) return b.runs - a.runs;
    return a.overIndex - b.overIndex;
  });

  const highestScoringOver =
    oversList.length > 0
      ? {
          overIndex: oversList[0].overIndex,
          overNumber: oversList[0].overNumber,
          runs: oversList[0].runs,
          wickets: oversList[0].wickets,
          legalBalls: oversList[0].legalBalls,
          bowlers: Array.from(oversList[0].bowlers),
        }
      : null;

  const resultText = buildResultText({
    innings,
    battingTeam,
    bowlingTeam,
    runs: scorecard.runs,
    wickets: scorecard.wickets,
    previousInnings,
    target,
  });

  return {
    matchId: match.id,
    teamA: match.team_a,
    teamB: match.team_b,
    cycle: Number(cycle),
    innings: Number(innings),
    battingTeam,
    bowlingTeam,
    runs: scorecard.runs,
    wickets: scorecard.wickets,
    legalBalls: scorecard.legalBalls,
    overs: scorecard.overs,
    runRate: scorecard.runRate,
    completed: completion.completed,
    completionReason: completion.reason,
    topScorer,
    batterBoundaries: {
      fours: totalFours,
      sixes: totalSixes,
      total: totalFours + totalSixes,
    },
    leadingWicketTaker,
    extras,
    highestScoringOver,
    previousInnings,
    target,
    resultText,
    ballCount: orderedCurrent.length,
  };
}

// Build canonical DB-backed facts; the LLM only picks 3 fact IDs and never writes numbers or names.
function buildSummaryFactRegistry(facts) {
  const registry = {};

  const finishNote =
    facts.completionReason === 'all_out'
      ? 'all out'
      : facts.completionReason === 'target_achieved'
        ? 'target chased'
        : `${MAX_OVERS} overs complete`;

  registry.innings_total = {
    factId: 'innings_total',
    category: 'scoring',
    title: 'Final Total',
    text: `${facts.battingTeam} finished on ${facts.runs}/${facts.wickets} in ${facts.overs} overs (${finishNote}).`,
  };

  registry.run_rate = {
    factId: 'run_rate',
    category: 'scoring',
    title: 'Scoring Rate',
    text: `${facts.battingTeam} scored at ${Number(facts.runRate).toFixed(2)} runs per over across ${facts.legalBalls} legal deliveries.`,
  };

  if (facts.topScorer && facts.topScorer.runs > 0) {
    const t = facts.topScorer;
    registry.top_scorer = {
      factId: 'top_scorer',
      category: 'batting',
      title: 'Top Scorer',
      text: `${t.name} led the innings with ${t.runs} run${t.runs === 1 ? '' : 's'} (${t.fours} four${t.fours === 1 ? '' : 's'}, ${t.sixes} six${t.sixes === 1 ? '' : 'es'}).`,
    };
  }

  if (facts.batterBoundaries && facts.batterBoundaries.total > 0) {
    const b = facts.batterBoundaries;
    registry.boundaries = {
      factId: 'boundaries',
      category: 'batting',
      title: 'Boundary Count',
      text: `${facts.battingTeam} struck ${b.total} boundar${b.total === 1 ? 'y' : 'ies'} (${b.fours} four${b.fours === 1 ? '' : 's'} and ${b.sixes} six${b.sixes === 1 ? '' : 'es'}).`,
    };
  }

  if (facts.leadingWicketTaker && facts.leadingWicketTaker.wickets > 0) {
    const w = facts.leadingWicketTaker;
    registry.leading_wicket_taker = {
      factId: 'leading_wicket_taker',
      category: 'bowling',
      title: 'Leading Bowler',
      text: `${w.name} topped the bowling figures with ${w.wickets} wicket${w.wickets === 1 ? '' : 's'} for ${w.runsConceded} run${w.runsConceded === 1 ? '' : 's'} in ${w.overs} overs.`,
    };
  }

  if (facts.extras && facts.extras.total > 0) {
    const e = facts.extras;
    registry.extras = {
      factId: 'extras',
      category: 'extras',
      title: 'Extras Conceded',
      text: `Extras added ${e.total} run${e.total === 1 ? '' : 's'} (${e.wides} wide${e.wides === 1 ? '' : 's'}, ${e.noballs} no-ball${e.noballs === 1 ? '' : 's'}, ${e.byes} bye${e.byes === 1 ? '' : 's'}, ${e.legbyes} leg-bye${e.legbyes === 1 ? '' : 's'}).`,
    };
  }

  if (facts.highestScoringOver) {
    const o = facts.highestScoringOver;
    const bowlerLabel = o.bowlers.length > 0 ? ` (${o.bowlers.join(', ')})` : '';
    registry.highest_scoring_over = {
      factId: 'highest_scoring_over',
      category: 'momentum',
      title: 'Biggest Over',
      text: `Over ${o.overNumber}${bowlerLabel} was the highest-scoring over with ${o.runs} run${o.runs === 1 ? '' : 's'} and ${o.wickets} wicket${o.wickets === 1 ? '' : 's'}.`,
    };
  }

  if (facts.innings === 1) {
    const nextTarget = facts.runs + 1;
    registry.target_set = {
      factId: 'target_set',
      category: 'result',
      title: 'Target Set',
      text: `${facts.battingTeam} set ${facts.bowlingTeam} a target of ${nextTarget} run${nextTarget === 1 ? '' : 's'} to win.`,
    };
  } else if (facts.resultText) {
    registry.match_result = {
      factId: 'match_result',
      category: 'result',
      title: 'Match Result',
      text: `${facts.resultText}.`,
    };
  }

  return registry;
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const firstNl = trimmed.indexOf('\n');
    trimmed = firstNl === -1 ? trimmed.slice(3) : trimmed.slice(firstNl + 1);
  }
  if (trimmed.endsWith('```')) {
    trimmed = trimmed.slice(0, -3);
  }
  trimmed = trimmed.trim();
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Validate exactly 3 distinct grounded highlights; reject unknown/duplicate/unsupported fact IDs.
function validateSummarySelection(parsed, factRegistry) {
  if (!parsed || !Array.isArray(parsed.highlights) || parsed.highlights.length !== 3) {
    return { valid: false, errorCode: 'AI_INVALID_RESPONSE', reason: 'expected_3_highlights' };
  }

  const usedPrimaryIds = new Set();
  const validated = [];

  for (const item of parsed.highlights) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, errorCode: 'AI_INVALID_RESPONSE', reason: 'invalid_highlight_item' };
    }

    const category = typeof item.category === 'string' ? item.category.trim().toLowerCase() : '';
    if (!ALLOWED_HIGHLIGHT_CATEGORIES.has(category)) {
      return { valid: false, errorCode: 'AI_HALLUCINATED_FIELD', reason: `invalid_category:${category}` };
    }

    if (!Array.isArray(item.factIds) || item.factIds.length === 0) {
      return { valid: false, errorCode: 'AI_HALLUCINATED_FIELD', reason: 'missing_fact_ids' };
    }

    const uniqueFactIds = [];
    for (const id of item.factIds) {
      if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(factRegistry, id)) {
        return {
          valid: false,
          errorCode: 'AI_HALLUCINATED_FIELD',
          reason: `unsupported_fact_id:${String(id)}`,
        };
      }
      if (!uniqueFactIds.includes(id)) {
        uniqueFactIds.push(id);
      }
    }

    const primaryId = uniqueFactIds[0];
    if (usedPrimaryIds.has(primaryId)) {
      return {
        valid: false,
        errorCode: 'AI_INVALID_RESPONSE',
        reason: `duplicate_highlight_fact:${primaryId}`,
      };
    }
    usedPrimaryIds.add(primaryId);

    const primaryFact = factRegistry[primaryId];
    // Combine verified DB sentences only (at most 2 facts per card for crisp readability).
    const combinedText = uniqueFactIds
      .slice(0, 2)
      .map((id) => factRegistry[id].text)
      .join(' ');

    validated.push({
      category: primaryFact.category,
      title: primaryFact.title,
      factIds: uniqueFactIds.slice(0, 2),
      text: combinedText,
    });
  }

  return { valid: true, value: validated };
}

function buildDeterministicHighlights(factRegistry) {
  const chosen = [];
  for (const factId of FALLBACK_FACT_PRIORITY) {
    if (factRegistry[factId]) {
      const fact = factRegistry[factId];
      chosen.push({
        category: fact.category,
        title: fact.title,
        factIds: [fact.factId],
        text: fact.text,
      });
    }
    if (chosen.length === 3) break;
  }
  return chosen;
}

async function generateHighlightsForFacts(facts, options = {}) {
  const factRegistry = buildSummaryFactRegistry(facts);
  const availableFactsSummary = Object.values(factRegistry).map((f) => ({
    factId: f.factId,
    category: f.category,
    title: f.title,
  }));

  const systemPrompt = [
    'You select 3 distinct cricket innings highlights from a verified fact list.',
    'Return ONLY JSON matching: {"highlights":[{"category":"...","factIds":["..."]},{"category":"...","factIds":["..."]},{"category":"...","factIds":["..."]}]}.',
    'Choose EXACTLY 3 highlights with 3 DIFFERENT primary factIds.',
    'Only use factIds and categories listed in the input JSON.',
    'Never invent new factIds, player names, statistics, or free-form prose.',
  ].join(' ');

  const userPrompt = JSON.stringify({
    innings: facts.innings,
    battingTeam: facts.battingTeam,
    completionReason: facts.completionReason,
    availableFacts: availableFactsSummary,
  });

  const configuredProviders = parseProviderList(process.env.AI_SUMMARY_PROVIDERS);

  try {
    const aiRes = await requestCompletionWithMeta({
      systemPrompt,
      userPrompt,
      jsonMode: true,
      maxTokens: 180,
      temperature: 0.1,
      priority: 'background',
      // Shares the existing background commentary budget so summaries never consume moderation's floor.
      category: 'commentary',
      providers: options.providers || configuredProviders,
      validateResponse: (rawText) => {
        const parsed = parseJsonObject(rawText);
        if (!parsed) {
          return { valid: false, errorCode: 'AI_INVALID_RESPONSE', reason: 'malformed_json' };
        }
        return validateSummarySelection(parsed, factRegistry);
      },
      enforceQuota: options.enforceQuota,
      skipQuota: options.skipQuota,
      targetPool: options.targetPool || pool,
      fetchImpl: options.fetchImpl,
    });

    return {
      highlights: aiRes.validated,
      source: 'ai',
      provider: aiRes.provider,
      model: aiRes.model,
      latencyMs: aiRes.latencyMs,
      factRegistry,
    };
  } catch (err) {
    console.warn(
      `InningsSummary [fallback] for ${facts.matchId} c${facts.cycle} inn${facts.innings}: ${err.code || err.message}`
    );
    return {
      highlights: buildDeterministicHighlights(factRegistry),
      source: 'fallback',
      provider: null,
      model: null,
      latencyMs: null,
      reason: err.code || 'ai_unavailable',
      factRegistry,
    };
  }
}

async function fetchCompletedInningsSnapshot(matchId, cycle, innings, targetPool = pool) {
  const client = await targetPool.connect();
  try {
    // REPEATABLE READ guarantees exact single-cycle isolation and consistent innings 1/2 facts.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const matchRes = await client.query(
      'SELECT id, team_a, team_b, status FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rows.length === 0) {
      await client.query('COMMIT');
      return null;
    }

    const ballsRes = await client.query(
      `SELECT seq, match_id, cycle, innings, "over", ball_in_over,
              batter, bowler, runs, extra_type, extra_runs,
              is_wicket, is_legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings IN (1, $3)
       ORDER BY seq ASC`,
      [matchId, cycle, innings]
    );

    await client.query('COMMIT');

    const currentBalls = ballsRes.rows.filter((b) => Number(b.innings) === Number(innings));
    const previousBalls =
      Number(innings) === 2 ? ballsRes.rows.filter((b) => Number(b.innings) === 1) : [];

    if (currentBalls.length === 0) {
      return null;
    }

    return buildCompletedInningsFacts({
      match: matchRes.rows[0],
      cycle,
      innings,
      currentBalls,
      previousBalls,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function persistSummary(facts, result, targetPool = pool) {
  const insertRes = await targetPool.query(
    `INSERT INTO innings_summaries (
       match_id, cycle, innings, batting_team, bowling_team,
       runs, wickets, legal_balls, overs, run_rate, target, result_text,
       highlights, source, provider, model, status
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, 'completed')
     ON CONFLICT (match_id, cycle, innings) DO NOTHING
     RETURNING id, match_id, cycle, innings, batting_team, bowling_team,
               runs, wickets, legal_balls, overs, run_rate, target, result_text,
               highlights, source, provider, model, status, created_at`,
    [
      facts.matchId,
      facts.cycle,
      facts.innings,
      facts.battingTeam,
      facts.bowlingTeam,
      facts.runs,
      facts.wickets,
      facts.legalBalls,
      facts.overs,
      facts.runRate,
      facts.target,
      facts.resultText,
      JSON.stringify(result.highlights),
      result.source,
      result.provider,
      result.model,
    ]
  );

  return insertRes.rows[0] || null;
}

// Generate and persist exactly one summary for a completed (matchId, cycle, innings).
async function ensureInningsSummary(matchId, cycle, innings, options = {}) {
  const targetPool = options.targetPool || pool;
  const key = `${matchId}:${cycle}:${innings}`;

  if (inFlightKeys.has(key)) {
    return { created: false, reason: 'in_flight', summary: null };
  }

  inFlightKeys.add(key);
  try {
    const existingRes = await targetPool.query(
      `SELECT id FROM innings_summaries WHERE match_id = $1 AND cycle = $2 AND innings = $3`,
      [matchId, cycle, innings]
    );
    if (existingRes.rows.length > 0) {
      return { created: false, reason: 'already_exists', summary: null };
    }

    const facts = await fetchCompletedInningsSnapshot(matchId, cycle, innings, targetPool);
    if (!facts || !facts.completed) {
      return { created: false, reason: 'not_completed', summary: null };
    }

    const result = await generateHighlightsForFacts(facts, options);
    const saved = await persistSummary(facts, result, targetPool);
    if (!saved) {
      return { created: false, reason: 'already_exists', summary: null };
    }

    console.info(
      `InningsSummary [${saved.source}${saved.provider ? `:${saved.provider}` : ''}] saved ${matchId} c${cycle} inn${innings}`
    );

    if (options.emitEvent !== false) {
      ballEvents.emit('innings_summary', saved);
    }

    return { created: true, reason: null, summary: saved, facts };
  } finally {
    inFlightKeys.delete(key);
  }
}

async function pumpQueue() {
  if (activeWorker) return;
  activeWorker = true;
  try {
    while (pendingQueue.length > 0) {
      const job = pendingQueue.shift();
      queuedKeys.delete(job.key);
      try {
        await ensureInningsSummary(job.matchId, job.cycle, job.innings);
      } catch (err) {
        console.error(`InningsSummary error for ${job.key}:`, err.message);
      }
    }
  } finally {
    activeWorker = false;
    notifyIdleIfEmpty();
  }
}

function enqueueInningsSummaryCheck(ball) {
  if (!ball || !ball.match_id || !Number.isInteger(Number(ball.cycle))) {
    return false;
  }

  const innings = Number(ball.innings);
  if (innings !== 1 && innings !== 2) return false;

  // Fast skip when an innings cannot possibly be finished on this ball.
  const couldFinishInnings1 =
    innings === 1 && (Boolean(ball.is_wicket) || Number(ball.over) >= MAX_OVERS - 1);
  const couldFinishInnings2 =
    innings === 2 &&
    (Boolean(ball.is_wicket) ||
      Number(ball.over) >= MAX_OVERS - 1 ||
      Number(ball.runs || 0) > 0 ||
      Number(ball.extra_runs || 0) > 0);

  if (!couldFinishInnings1 && !couldFinishInnings2) {
    return false;
  }

  const key = `${ball.match_id}:${ball.cycle}:${innings}`;
  if (queuedKeys.has(key) || inFlightKeys.has(key)) {
    return false;
  }
  if (pendingQueue.length >= MAX_SUMMARY_QUEUE) {
    return false;
  }

  queuedKeys.add(key);
  pendingQueue.push({
    key,
    matchId: ball.match_id,
    cycle: Number(ball.cycle),
    innings,
  });
  void pumpQueue();
  return true;
}

// Recover only the most recent 1-2 completed innings missing a summary after server restart.
async function recoverMissingInningsSummaries(matchId = 'demo', options = {}) {
  const targetPool = options.targetPool || pool;
  const maxRecover = Number.isInteger(options.maxRecover)
    ? Math.max(0, options.maxRecover)
    : DEFAULT_MAX_RECOVER;
  if (maxRecover === 0) return [];

  const recentRes = await targetPool.query(
    `SELECT DISTINCT cycle, innings
     FROM balls
     WHERE match_id = $1
     ORDER BY cycle DESC, innings DESC
     LIMIT 4`,
    [matchId]
  );

  const recovered = [];
  for (const row of recentRes.rows) {
    if (recovered.length >= maxRecover) break;
    const result = await ensureInningsSummary(matchId, Number(row.cycle), Number(row.innings), {
      ...options,
      targetPool,
    });
    if (result.created && result.summary) {
      recovered.push(result.summary);
    }
  }
  return recovered;
}

async function getInningsSummaries(matchId, { cycle = null, limit = 6, targetPool = pool } = {}) {
  const params = [matchId];
  let whereCycle = '';
  if (cycle !== null) {
    params.push(cycle);
    whereCycle = ` AND cycle = $${params.length}`;
  }
  params.push(limit);

  const res = await targetPool.query(
    `SELECT id, match_id, cycle, innings, batting_team, bowling_team,
            runs, wickets, legal_balls, overs, run_rate, target, result_text,
            highlights, source, provider, model, status, created_at
     FROM innings_summaries
     WHERE match_id = $1${whereCycle}
     ORDER BY cycle DESC, innings DESC
     LIMIT $${params.length}`,
    params
  );

  return res.rows;
}

// Trigger summary checks asynchronously after ball commit so simulator ticks never wait.
ballEvents.on('ball', (ball) => {
  setImmediate(() => {
    enqueueInningsSummaryCheck(ball);
  });
});

module.exports = {
  MAX_OVERS,
  MAX_LEGAL_BALLS,
  MAX_WICKETS,
  ALLOWED_HIGHLIGHT_CATEGORIES,
  isInningsCompleted,
  buildCompletedInningsFacts,
  buildSummaryFactRegistry,
  validateSummarySelection,
  buildDeterministicHighlights,
  generateHighlightsForFacts,
  fetchCompletedInningsSnapshot,
  ensureInningsSummary,
  enqueueInningsSummaryCheck,
  recoverMissingInningsSummaries,
  getInningsSummaries,
  waitForSummaryIdle,
  resetInningsSummaryQueue,
};

const SNAPSHOT_KEY_PREFIX = 'krikbuzz_offline_snapshot_v1:';
const MAX_CACHED_BALLS = 30;

function getStorageKey(matchId) {
  return `${SNAPSHOT_KEY_PREFIX}${matchId}`;
}

function getActiveInningsScorecard(innings) {
  const inn1 = innings?.[0] || {
    innings: 1,
    runs: 0,
    wickets: 0,
    overs: '0.0',
    runRate: 0,
    legalBalls: 0,
    topScorer: null,
  };
  const inn2 = innings?.[1];
  const hasInn2 =
    inn2 && (inn2.legalBalls > 0 || inn2.runs > 0 || inn2.wickets > 0);
  return hasInn2 ? inn2 : inn1;
}

function isValidInningsEntry(sc) {
  return (
    Boolean(sc) &&
    typeof sc === 'object' &&
    Number.isInteger(sc.innings) &&
    Number.isFinite(Number(sc.runs)) &&
    Number.isFinite(Number(sc.wickets)) &&
    Number.isFinite(Number(sc.legalBalls)) &&
    typeof sc.overs === 'string' &&
    Number.isFinite(Number(sc.runRate))
  );
}

// Sanitize balls strictly to public delivery fields (never auth, predictions, or chat).
function sanitizePublicBalls(balls) {
  if (!Array.isArray(balls)) return [];
  return [...balls]
    .filter((b) => b && Number.isInteger(b.seq))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_CACHED_BALLS)
    .map((b) => ({
      seq: Number(b.seq),
      match_id: String(b.match_id || ''),
      cycle: Number(b.cycle || 1),
      innings: Number(b.innings || 1),
      over: Number(b.over || 0),
      ball_in_over: Number(b.ball_in_over || 0),
      batter: String(b.batter || ''),
      bowler: String(b.bowler || ''),
      runs: Number(b.runs || 0),
      extra_type: b.extra_type || null,
      extra_runs: Number(b.extra_runs || 0),
      is_wicket: Boolean(b.is_wicket),
      is_legal: b.is_legal !== false,
      commentary: typeof b.commentary === 'string' ? b.commentary : null,
      created_at: b.created_at || null,
    }));
}

export function deriveMatchCycle(balls, fallbackCycle = 1) {
  if (!Array.isArray(balls) || balls.length === 0) {
    return fallbackCycle;
  }
  return balls.reduce((max, b) => Math.max(max, Number(b.cycle || 1)), 1);
}

export function parseAndValidateSnapshot(raw, expectedMatchId) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (expectedMatchId && parsed.matchId !== expectedMatchId) {
      return null;
    }
    if (typeof parsed.teamA !== 'string' || typeof parsed.teamB !== 'string') {
      return null;
    }
    if (!Number.isInteger(parsed.cycle) || parsed.cycle < 1) {
      return null;
    }
    if (!Number.isInteger(parsed.latestSeq) || parsed.latestSeq < 0) {
      return null;
    }
    if (!Array.isArray(parsed.innings) || parsed.innings.length < 2) {
      return null;
    }
    if (!isValidInningsEntry(parsed.innings[0]) || !isValidInningsEntry(parsed.innings[1])) {
      return null;
    }
    if (typeof parsed.updatedAt !== 'string' || Number.isNaN(Date.parse(parsed.updatedAt))) {
      return null;
    }

    return {
      ...parsed,
      balls: sanitizePublicBalls(parsed.balls),
    };
  } catch {
    return null;
  }
}

export function isNewerSnapshot(candidate, existing) {
  if (!candidate) return false;
  if (!existing) return true;

  if (candidate.cycle > existing.cycle) return true;
  if (candidate.cycle < existing.cycle) return false;

  if (candidate.latestSeq > existing.latestSeq) return true;
  if (candidate.latestSeq < existing.latestSeq) return false;

  // At the same (cycle, seq), allow refreshing commentary or same/newer innings progress.
  const candActive = getActiveInningsScorecard(candidate.innings);
  const prevActive = getActiveInningsScorecard(existing.innings);
  if (candActive.innings > prevActive.innings) return true;
  if (candActive.innings < prevActive.innings) return false;

  return (
    Number(candActive.legalBalls) >= Number(prevActive.legalBalls) &&
    Number(candActive.runs) >= Number(prevActive.runs)
  );
}

export function loadOfflineSnapshot(matchId, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage || !matchId) return null;
  const key = getStorageKey(matchId);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const valid = parseAndValidateSnapshot(raw, matchId);
    if (!valid) {
      // Remove corrupted cached snapshot safely so future saves succeed.
      storage.removeItem(key);
      return null;
    }
    return valid;
  } catch {
    return null;
  }
}

function isSafeMatchId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDashOrUnderscore = code === 45 || code === 95;
    if (!isDigit && !isUpper && !isLower && !isDashOrUnderscore) {
      return false;
    }
  }
  return true;
}

function sanitizeText(value, fallback = '', maxLen = 160) {
  if (typeof value !== 'string') return fallback;
  let out = '';
  for (let i = 0; i < value.length && out.length < maxLen; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += value[i];
    }
  }
  return out.trim() || fallback;
}

function sanitizeInningsEntry(entry, fallbackInnings) {
  const top =
    entry && entry.topScorer && typeof entry.topScorer === 'object'
      ? {
          name: sanitizeText(entry.topScorer.name, '', 80),
          runs: Number.isFinite(Number(entry.topScorer.runs)) ? Number(entry.topScorer.runs) : 0,
        }
      : null;

  return {
    innings: Number(entry?.innings) === 2 ? 2 : fallbackInnings,
    runs: Number.isFinite(Number(entry?.runs)) ? Number(entry.runs) : 0,
    wickets: Number.isFinite(Number(entry?.wickets)) ? Number(entry.wickets) : 0,
    legalBalls: Number.isFinite(Number(entry?.legalBalls)) ? Number(entry.legalBalls) : 0,
    overs: sanitizeText(String(entry?.overs ?? '0.0'), '0.0', 12),
    runRate: Number.isFinite(Number(entry?.runRate)) ? Number(entry.runRate) : 0,
    topScorer: top && top.name ? top : null,
  };
}

export function saveOfflineSnapshot(
  { match, innings, cycle, latestSeq, balls, updatedAt },
  storage = typeof localStorage !== 'undefined' ? localStorage : null
) {
  if (!storage || !match || !match.id || !Array.isArray(innings) || innings.length < 2) {
    return null;
  }
  if (!isValidInningsEntry(innings[0]) || !isValidInningsEntry(innings[1])) {
    return null;
  }

  const rawId = String(match.id);
  const safeMatchId = rawId === 'demo' ? 'demo' : isSafeMatchId(rawId) ? rawId : null;
  if (!safeMatchId) {
    return null;
  }

  // Allowlist stored snapshot keys strictly so a remote response can never poison arbitrary storage keys.
  const storageKey =
    safeMatchId === 'demo'
      ? `${SNAPSHOT_KEY_PREFIX}demo`
      : getStorageKey(safeMatchId);

  const safeSeq = Number.isInteger(latestSeq) && latestSeq >= 0 ? latestSeq : 0;
  const safeBalls = sanitizePublicBalls(balls);
  const safeCycle = Number.isInteger(cycle) && cycle >= 1 ? cycle : deriveMatchCycle(safeBalls, 1);
  const safeInnings = [sanitizeInningsEntry(innings[0], 1), sanitizeInningsEntry(innings[1], 2)];
  const active = getActiveInningsScorecard(safeInnings);

  const candidate = {
    matchId: safeMatchId,
    teamA: sanitizeText(match.team_a, 'India', 60),
    teamB: sanitizeText(match.team_b, 'Australia', 60),
    status: sanitizeText(match.status, 'live', 32),
    cycle: safeCycle,
    activeInnings: active.innings,
    runs: active.runs,
    wickets: active.wickets,
    overs: active.overs,
    runRate: active.runRate,
    topScorer: active.topScorer,
    innings: safeInnings,
    latestSeq: safeSeq,
    balls: safeBalls,
    updatedAt: sanitizeText(updatedAt, new Date().toISOString(), 40),
  };

  const existing = loadOfflineSnapshot(candidate.matchId, storage);
  if (!isNewerSnapshot(candidate, existing)) {
    return existing;
  }

  try {
    // Only persist validated public snapshots for the exact active match key.
    if (safeMatchId !== 'demo' && !isSafeMatchId(safeMatchId)) {
      return null;
    }
    const serialized = JSON.stringify(candidate);
    storage.setItem(storageKey, serialized);
    return candidate;
  } catch {
    return null;
  }
}

export function formatSnapshotTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

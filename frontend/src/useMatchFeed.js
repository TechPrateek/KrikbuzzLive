import { useCallback, useEffect, useRef, useState } from 'react';
import {
  WS_URL,
  fetchChatMessages,
  fetchInningsSummaries,
  fetchLeaderboard,
  fetchMyPredictions,
  fetchRecentBalls,
  fetchScorecard,
} from './api';
import {
  deriveMatchCycle,
  loadOfflineSnapshot,
  saveOfflineSnapshot,
} from './offlineScorecard';

const MAX_FEED_BALLS = 60;
const MAX_CHAT_MESSAGES = 50;
const MAX_INNINGS_SUMMARIES = 12;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 10000;
const SCORECARD_DEBOUNCE_MS = 300;
const COMMENTARY_PENDING_WINDOW_MS = 15000;

function isRecentlyCreated(createdAt) {
  if (!createdAt) return false;
  const ts = Date.parse(createdAt);
  return Number.isFinite(ts) && Date.now() - ts < COMMENTARY_PENDING_WINDOW_MS;
}

function mergeChatMessages(existing, incoming) {
  const byId = new Map();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values())
    .sort((a, b) => a.id - b.id)
    .slice(-MAX_CHAT_MESSAGES);
}

function mergeInningsSummaries(existing, incoming) {
  const byKey = new Map();
  for (const item of existing) {
    if (!item || !item.cycle || !item.innings) continue;
    byKey.set(`${item.match_id || 'demo'}:${item.cycle}:${item.innings}`, item);
  }
  for (const item of incoming) {
    if (!item || !item.cycle || !item.innings) continue;
    byKey.set(`${item.match_id || 'demo'}:${item.cycle}:${item.innings}`, item);
  }
  return Array.from(byKey.values())
    .sort((a, b) => {
      if (Number(b.cycle) !== Number(a.cycle)) {
        return Number(b.cycle) - Number(a.cycle);
      }
      return Number(b.innings) - Number(a.innings);
    })
    .slice(0, MAX_INNINGS_SUMMARIES);
}

function mergeFeedBalls(existing, incomingNewestFirst, pendingCommentary) {
  const bySeq = new Map();
  for (const ball of existing) {
    bySeq.set(ball.seq, ball);
  }

  for (const ball of incomingNewestFirst) {
    const prev = bySeq.get(ball.seq);
    const buffered = pendingCommentary.get(ball.seq);
    if (buffered) {
      pendingCommentary.delete(ball.seq);
    }

    const commentary =
      ball.commentary || (prev && prev.commentary) || buffered || null;

    bySeq.set(ball.seq, {
      ...(prev || {}),
      ...ball,
      commentary,
      commentaryPending: commentary
        ? false
        : prev
          ? Boolean(prev.commentaryPending)
          : isRecentlyCreated(ball.created_at),
    });
  }

  return Array.from(bySeq.values())
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_FEED_BALLS);
}

export function useMatchFeed(matchId, token, { onSessionExpired } = {}) {
  const [balls, setBalls] = useState([]);
  const [match, setMatch] = useState(null);
  const [innings, setInnings] = useState(null);
  const [leaderboard, setLeaderboard] = useState([]);
  const [myPredictions, setMyPredictions] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [inningsSummaries, setInningsSummaries] = useState([]);
  const [currentCycle, setCurrentCycle] = useState(1);
  const [status, setStatus] = useState(
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'reconnecting'
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isCachedView, setIsCachedView] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState(null);
  const [attempt, setAttempt] = useState(0);

  const tokenRef = useRef(token);
  tokenRef.current = token;

  const onSessionExpiredRef = useRef(onSessionExpired);
  onSessionExpiredRef.current = onSessionExpired;

  const refreshMyPredictions = useCallback(async () => {
    if (!tokenRef.current) {
      return;
    }
    try {
      const data = await fetchMyPredictions(matchId, tokenRef.current);
      setMyPredictions(data.predictions || []);
    } catch (err) {
      if (err.status === 401 && onSessionExpiredRef.current) {
        onSessionExpiredRef.current();
      }
    }
  }, [matchId]);

  const appendLocalPrediction = useCallback((prediction) => {
    setMyPredictions((prev) => {
      if (prev.some((item) => item.id === prediction.id)) {
        return prev;
      }
      return [{ ...prediction, status: 'pending' }, ...prev];
    });
  }, []);

  const appendLocalChatMessage = useCallback((message) => {
    setChatMessages((prev) => mergeChatMessages(prev, [message]));
  }, []);

  useEffect(() => {
    // Guards against stale async callbacks and React StrictMode double-mount leaks.
    let disposed = false;
    let initialLoaded = false;
    let needsReconnectSync = false;
    let syncInFlight = false;
    let ws = null;
    let reconnectTimer = null;
    let scorecardTimer = null;
    let backoffMs = INITIAL_BACKOFF_MS;
    let lastSeq = 0;
    let currentCycle = 1;
    let latestBalls = [];
    let latestMatch = null;
    let latestInnings = null;
    const pendingCommentary = new Map();
    const abortController = new AbortController();

    function closeSocketCleanly() {
      if (!ws) return;
      // Detach handlers first so manual close never triggers an extra reconnect cycle.
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
      ws = null;
    }

    function persistSnapshotNow({ cycleOverride, seqOverride } = {}) {
      if (!latestMatch || !latestInnings) return;
      const snapCycle = Number.isInteger(cycleOverride) ? cycleOverride : currentCycle;
      const snapSeq = Number.isInteger(seqOverride) ? seqOverride : lastSeq;
      // Only include balls belonging to the exact (cycle, latestSeq) snapshot of this scorecard.
      const consistentBalls = latestBalls.filter(
        (b) => Number(b.cycle || 1) === snapCycle && Number(b.seq) <= snapSeq
      );
      // Anchor snapshot identity to the trusted matchId prop rather than remote payload id.
      const safeMatch = {
        id: matchId,
        team_a: typeof latestMatch.team_a === 'string' ? latestMatch.team_a.slice(0, 60) : 'India',
        team_b: typeof latestMatch.team_b === 'string' ? latestMatch.team_b.slice(0, 60) : 'Australia',
        status: typeof latestMatch.status === 'string' ? latestMatch.status.slice(0, 32) : 'live',
      };
      const saved = saveOfflineSnapshot({
        match: safeMatch,
        innings: latestInnings,
        cycle: snapCycle,
        latestSeq: snapSeq,
        balls: consistentBalls,
      });
      if (saved) {
        setSnapshotUpdatedAt(saved.updatedAt);
      }
    }

    async function refreshScorecard() {
      try {
        const data = await fetchScorecard(matchId, abortController.signal);
        if (disposed) return;
        latestMatch = data.match;
        latestInnings = data.innings;
        setMatch(data.match);
        setInnings(data.innings);
        persistSnapshotNow({ cycleOverride: data.cycle, seqOverride: data.latestSeq });
      } catch (err) {
        if (err.name !== 'AbortError') {
          // Keep showing the last known scorecard if a background refresh fails.
        }
      }
    }

    async function syncAfterReconnect() {
      syncInFlight = true;
      try {
        const tasks = [
          fetchRecentBalls(matchId, MAX_FEED_BALLS, abortController.signal),
          fetchScorecard(matchId, abortController.signal),
          fetchLeaderboard(matchId, abortController.signal),
          fetchChatMessages(matchId, MAX_CHAT_MESSAGES, abortController.signal),
          tokenRef.current
            ? fetchMyPredictions(matchId, tokenRef.current, abortController.signal)
            : Promise.resolve({ predictions: [] }),
          fetchInningsSummaries(matchId, { limit: 6, signal: abortController.signal }),
        ];

        const [ballsRes, scRes, lbRes, chatRes, predRes, sumRes] = await Promise.allSettled(tasks);
        if (disposed) return false;

        if (predRes.status === 'rejected' && predRes.reason?.status === 401) {
          if (onSessionExpiredRef.current) {
            onSessionExpiredRef.current();
          }
          return false;
        }

        // Only restore LIVE status if core match data synchronization actually succeeded.
        if (ballsRes.status !== 'fulfilled' || scRes.status !== 'fulfilled') {
          return false;
        }

        const persisted = ballsRes.value.balls || [];
        const maxFetchedSeq = persisted.length ? persisted[persisted.length - 1].seq : 0;
        const fetchedCycle = deriveMatchCycle(persisted, currentCycle);

        // Protect newer live cycle/seq state against any stale response.
        if (fetchedCycle > currentCycle || (fetchedCycle === currentCycle && maxFetchedSeq >= lastSeq)) {
          if (maxFetchedSeq > lastSeq) {
            lastSeq = maxFetchedSeq;
          }
          currentCycle = fetchedCycle;
          setCurrentCycle(fetchedCycle);
          latestMatch = scRes.value.match;
          latestInnings = scRes.value.innings;
          setMatch(scRes.value.match);
          setInnings(scRes.value.innings);
        }

        setBalls((prev) => {
          const next = mergeFeedBalls(prev, [...persisted].reverse(), pendingCommentary);
          latestBalls = next;
          return next;
        });

        if (lbRes.status === 'fulfilled') {
          setLeaderboard(lbRes.value.leaderboard || []);
        }
        if (chatRes.status === 'fulfilled') {
          setChatMessages((prev) => mergeChatMessages(prev, chatRes.value.messages || []));
        }
        if (predRes.status === 'fulfilled') {
          setMyPredictions(predRes.value.predictions || []);
        }
        if (sumRes.status === 'fulfilled') {
          setInningsSummaries((prev) =>
            mergeInningsSummaries(prev, sumRes.value.summaries || [])
          );
          if (Number.isInteger(sumRes.value.currentCycle)) {
            setCurrentCycle((prev) => Math.max(prev, sumRes.value.currentCycle));
          }
        }

        persistSnapshotNow({
          cycleOverride: scRes.value.cycle,
          seqOverride: scRes.value.latestSeq,
        });
        setIsCachedView(false);
        return true;
      } catch {
        return false;
      } finally {
        syncInFlight = false;
      }
    }

    function scheduleScorecardRefresh() {
      clearTimeout(scorecardTimer);
      // Debounce bursts of replayed balls into one /scorecard request.
      scorecardTimer = setTimeout(refreshScorecard, SCORECARD_DEBOUNCE_MS);
    }

    function scheduleReconnect() {
      if (disposed) return;
      needsReconnectSync = true;
      setIsCachedView(true);
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setStatus('offline');
        return;
      }
      setStatus('reconnecting');
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!initialLoaded) {
          void init({ backgroundRetry: true });
        } else {
          connectWebSocket();
        }
      }, delay);
    }

    function connectWebSocket() {
      if (disposed) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setStatus('offline');
        return;
      }

      closeSocketCleanly();

      // Validate matchId with a linear character loop before opening WebSocket (no regex).
      const rawId = String(matchId || '');
      let validId = rawId.length > 0 && rawId.length <= 64;
      for (let i = 0; validId && i < rawId.length; i += 1) {
        const c = rawId.charCodeAt(i);
        validId =
          (c >= 48 && c <= 57) ||
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          c === 45 ||
          c === 95;
      }
      const safeMatchId = validId ? rawId : 'demo';
      const safeSince = Number.isInteger(lastSeq) && lastSeq >= 0 ? lastSeq : 0;
      const baseWs = new URL(WS_URL);
      if (baseWs.protocol !== 'ws:' && baseWs.protocol !== 'wss:') {
        setStatus('offline');
        return;
      }
      baseWs.pathname = '/ws';
      baseWs.search = `matchId=${encodeURIComponent(safeMatchId)}&since=${safeSince}`;
      ws = new WebSocket(baseWs.toString());

      ws.onopen = async () => {
        if (disposed) return;
        backoffMs = INITIAL_BACKOFF_MS;
        if (needsReconnectSync) {
          setStatus('reconnecting');
          // Refresh balls/commentary, leaderboard, chat, and predictions missed while offline.
          const synced = await syncAfterReconnect();
          if (disposed) return;
          if (synced) {
            needsReconnectSync = false;
            setStatus('live');
          } else {
            scheduleReconnect();
          }
          return;
        }
        setIsCachedView(false);
        setStatus('live');
      };

      ws.onmessage = (event) => {
        if (disposed) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'hello') {
          if (!needsReconnectSync && !syncInFlight) {
            setIsCachedView(false);
            setStatus('live');
          }
          return;
        }

        if (msg.type === 'leaderboard') {
          setLeaderboard(msg.leaderboard || []);
          refreshMyPredictions();
          return;
        }

        if (msg.type === 'chat') {
          setChatMessages((prev) => mergeChatMessages(prev, [msg]));
          return;
        }

        if (msg.type === 'innings_summary') {
          if (msg.summary && typeof msg.summary === 'object') {
            setInningsSummaries((prev) => mergeInningsSummaries(prev, [msg.summary]));
          }
          return;
        }

        if (msg.type === 'commentary') {
          if (!Number.isInteger(msg.seq) || typeof msg.commentary !== 'string') {
            return;
          }
          // Buffer in case commentary arrives before its ball row finishes REST/WS rendering.
          pendingCommentary.set(msg.seq, msg.commentary);
          // Update only the matching ball's commentary; never advance lastSeq or duplicate balls.
          setBalls((prev) => {
            const next = prev.map((item) =>
              item.seq === msg.seq
                ? { ...item, commentary: msg.commentary, commentaryPending: false }
                : item
            );
            latestBalls = next;
            return next;
          });
          return;
        }

        if (msg.type !== 'ball') {
          return;
        }

        // Ignore duplicates that overlap between initial REST load and WS replay.
        if (msg.seq <= lastSeq) {
          return;
        }
        lastSeq = msg.seq;
        const nextCycle = Math.max(currentCycle, Number(msg.cycle || 1));
        if (nextCycle > currentCycle) {
          currentCycle = nextCycle;
          setCurrentCycle(nextCycle);
        }

        const bufferedCommentary = pendingCommentary.get(msg.seq);
        if (bufferedCommentary) {
          pendingCommentary.delete(msg.seq);
        }
        const resolvedCommentary = msg.commentary || bufferedCommentary || null;

        setBalls((prev) => {
          if (prev.some((item) => item.seq === msg.seq)) {
            return prev;
          }
          const next = [
            {
              ...msg,
              commentary: resolvedCommentary,
              commentaryPending: !resolvedCommentary,
              isNew: true,
            },
            ...prev,
          ].slice(0, MAX_FEED_BALLS);
          latestBalls = next;
          return next;
        });

        scheduleScorecardRefresh();
      };

      ws.onerror = () => {
        // Let onclose handle scheduling reconnect so we never schedule twice.
      };

      ws.onclose = () => {
        ws = null;
        scheduleReconnect();
      };
    }

    function applyCachedSnapshotFallback() {
      const cached = loadOfflineSnapshot(matchId);
      if (!cached) {
        return false;
      }

      // Never allow an older cached cycle/seq to overwrite fresher live state in memory.
      if (
        !latestMatch ||
        cached.cycle > currentCycle ||
        (cached.cycle === currentCycle && cached.latestSeq >= lastSeq)
      ) {
        currentCycle = cached.cycle;
        lastSeq = cached.latestSeq;
        latestMatch = {
          id: cached.matchId,
          team_a: cached.teamA,
          team_b: cached.teamB,
          status: cached.status,
        };
        latestInnings = cached.innings;
        latestBalls = cached.balls || [];
        setMatch(latestMatch);
        setInnings(latestInnings);
        setBalls(latestBalls);
      }

      setSnapshotUpdatedAt(cached.updatedAt);
      setIsCachedView(true);
      setError(null);
      setLoading(false);
      return true;
    }

    function handleOffline() {
      if (disposed) return;
      needsReconnectSync = true;
      clearTimeout(reconnectTimer);
      closeSocketCleanly();
      if (latestMatch) {
        setIsCachedView(true);
      } else {
        applyCachedSnapshotFallback();
      }
      setStatus('offline');
    }

    function handleOnline() {
      if (disposed) return;
      backoffMs = INITIAL_BACKOFF_MS;
      setStatus('reconnecting');
      clearTimeout(reconnectTimer);
      if (!initialLoaded) {
        void init({ backgroundRetry: true });
      } else {
        needsReconnectSync = true;
        connectWebSocket();
      }
    }

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    async function init({ backgroundRetry = false } = {}) {
      if (!backgroundRetry) {
        setLoading(true);
        setError(null);
      }

      // If browser already reports offline at launch, load saved public snapshot immediately.
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        needsReconnectSync = true;
        setStatus('offline');
        if (!applyCachedSnapshotFallback()) {
          setError(
            'You are offline and no saved scorecard is stored on this device yet. Visit once while online to cache the latest scorecard.'
          );
          setLoading(false);
        }
        return;
      }

      try {
        const [ballsRes, scorecardRes, lbResult, chatResult, predResult, sumResult] = await Promise.all([
          fetchRecentBalls(matchId, 30, abortController.signal),
          fetchScorecard(matchId, abortController.signal),
          fetchLeaderboard(matchId, abortController.signal).catch(() => ({ leaderboard: [] })),
          fetchChatMessages(matchId, MAX_CHAT_MESSAGES, abortController.signal).catch(() => ({
            messages: [],
          })),
          tokenRef.current
            ? fetchMyPredictions(matchId, tokenRef.current, abortController.signal).catch((err) => {
                if (err.status === 401 && onSessionExpiredRef.current) {
                  onSessionExpiredRef.current();
                }
                return { predictions: [] };
              })
            : Promise.resolve({ predictions: [] }),
          fetchInningsSummaries(matchId, { limit: 6, signal: abortController.signal }).catch(
            () => ({ summaries: [] })
          ),
        ]);

        if (disposed) return;

        const recentBalls = ballsRes.balls || [];
        lastSeq = recentBalls.length ? recentBalls[recentBalls.length - 1].seq : 0;
        currentCycle = deriveMatchCycle(recentBalls, 1);

        // API returns seq ascending; reverse so newest delivery appears at the top.
        const merged = mergeFeedBalls([], [...recentBalls].reverse(), pendingCommentary);
        const loadedMatch = scorecardRes.match && typeof scorecardRes.match === 'object'
          ? {
              id: matchId,
              team_a: typeof scorecardRes.match.team_a === 'string' ? scorecardRes.match.team_a.slice(0, 60) : 'India',
              team_b: typeof scorecardRes.match.team_b === 'string' ? scorecardRes.match.team_b.slice(0, 60) : 'Australia',
              status: typeof scorecardRes.match.status === 'string' ? scorecardRes.match.status.slice(0, 32) : 'live',
            }
          : { id: matchId, team_a: 'India', team_b: 'Australia', status: 'live' };

        latestBalls = merged;
        latestMatch = loadedMatch;
        latestInnings = scorecardRes.innings;

        setBalls(merged);
        setMatch(loadedMatch);
        setInnings(scorecardRes.innings);
        setLeaderboard(lbResult.leaderboard || []);
        setChatMessages((chatResult.messages || []).slice(-MAX_CHAT_MESSAGES));
        setMyPredictions(predResult.predictions || []);
        setInningsSummaries(mergeInningsSummaries([], sumResult.summaries || []));
        setCurrentCycle(
          Math.max(
            currentCycle,
            Number(scorecardRes.cycle || 1),
            Number(sumResult.currentCycle || 1)
          )
        );
        setError(null);
        setLoading(false);
        setIsCachedView(false);
        needsReconnectSync = false;
        initialLoaded = true;

        persistSnapshotNow({
          cycleOverride: scorecardRes.cycle,
          seqOverride: scorecardRes.latestSeq,
        });
        connectWebSocket();
      } catch (err) {
        if (disposed || err.name === 'AbortError') return;
        needsReconnectSync = true;
        if (applyCachedSnapshotFallback()) {
          // Backend unreachable while browser thinks it is online -> keep retrying smoothly.
          scheduleReconnect();
        } else {
          setError(
            typeof navigator !== 'undefined' && !navigator.onLine
              ? 'You are offline and no saved scorecard is stored on this device yet. Visit once while online to cache the latest scorecard.'
              : err.message || 'Could not load match data'
          );
          setLoading(false);
        }
      }
    }

    void init();

    return () => {
      disposed = true;
      abortController.abort();
      clearTimeout(reconnectTimer);
      clearTimeout(scorecardTimer);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      closeSocketCleanly();
    };
  }, [matchId, attempt, refreshMyPredictions]);

  const isOffline = status === 'offline' || isCachedView;

  return {
    balls,
    match,
    innings,
    leaderboard,
    myPredictions,
    chatMessages,
    inningsSummaries,
    currentCycle,
    status,
    isOffline,
    isCachedView,
    snapshotUpdatedAt,
    loading,
    error,
    retry: () => setAttempt((prev) => prev + 1),
    refreshMyPredictions,
    appendLocalPrediction,
    appendLocalChatMessage,
  };
}

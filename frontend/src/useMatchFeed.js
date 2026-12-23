import { useCallback, useEffect, useRef, useState } from 'react';
import {
  WS_URL,
  fetchChatMessages,
  fetchLeaderboard,
  fetchMyPredictions,
  fetchRecentBalls,
  fetchScorecard,
} from './api';

const MAX_FEED_BALLS = 60;
const MAX_CHAT_MESSAGES = 50;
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

export function useMatchFeed(matchId, token) {
  const [balls, setBalls] = useState([]);
  const [match, setMatch] = useState(null);
  const [innings, setInnings] = useState(null);
  const [leaderboard, setLeaderboard] = useState([]);
  const [myPredictions, setMyPredictions] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [status, setStatus] = useState(
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'reconnecting'
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  const tokenRef = useRef(token);
  tokenRef.current = token;

  const refreshMyPredictions = useCallback(async () => {
    if (!tokenRef.current) {
      return;
    }
    try {
      const data = await fetchMyPredictions(matchId, tokenRef.current);
      setMyPredictions(data.predictions || []);
    } catch {
      // Keep existing predictions if a background refresh fails.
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
    let ws = null;
    let reconnectTimer = null;
    let scorecardTimer = null;
    let backoffMs = INITIAL_BACKOFF_MS;
    let lastSeq = 0;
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

    async function refreshScorecard() {
      try {
        const data = await fetchScorecard(matchId, abortController.signal);
        if (disposed) return;
        setMatch(data.match);
        setInnings(data.innings);
      } catch (err) {
        if (err.name !== 'AbortError') {
          // Keep showing the last known scorecard if a background refresh fails.
        }
      }
    }

    async function syncAfterReconnect() {
      try {
        const tasks = [
          fetchRecentBalls(matchId, MAX_FEED_BALLS, abortController.signal),
          fetchScorecard(matchId, abortController.signal),
          fetchLeaderboard(matchId, abortController.signal),
          fetchChatMessages(matchId, MAX_CHAT_MESSAGES, abortController.signal),
          tokenRef.current
            ? fetchMyPredictions(matchId, tokenRef.current, abortController.signal)
            : Promise.resolve({ predictions: [] }),
        ];

        const [ballsRes, scRes, lbRes, chatRes, predRes] = await Promise.allSettled(tasks);
        if (disposed) return;

        if (ballsRes.status === 'fulfilled') {
          const persisted = ballsRes.value.balls || [];
          const maxFetchedSeq = persisted.length ? persisted[persisted.length - 1].seq : 0;
          if (maxFetchedSeq > lastSeq) {
            lastSeq = maxFetchedSeq;
          }
          // Recover persisted commentary generated while offline without losing live WS updates.
          setBalls((prev) =>
            mergeFeedBalls(prev, [...persisted].reverse(), pendingCommentary)
          );
        }
        if (scRes.status === 'fulfilled') {
          setMatch(scRes.value.match);
          setInnings(scRes.value.innings);
        }
        if (lbRes.status === 'fulfilled') {
          setLeaderboard(lbRes.value.leaderboard || []);
        }
        if (chatRes.status === 'fulfilled') {
          setChatMessages((prev) => mergeChatMessages(prev, chatRes.value.messages || []));
        }
        if (predRes.status === 'fulfilled') {
          setMyPredictions(predRes.value.predictions || []);
        }
      } catch {
        // Ignore transient sync errors; user can still interact or retry.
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
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setStatus('offline');
        return;
      }
      setStatus('reconnecting');
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectWebSocket, delay);
    }

    function connectWebSocket() {
      if (disposed) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setStatus('offline');
        return;
      }

      closeSocketCleanly();

      // Always pass the latest seq so the server replays any missed balls on reconnect.
      const socketUrl = `${WS_URL}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeq}`;
      ws = new WebSocket(socketUrl);

      ws.onopen = () => {
        if (disposed) return;
        backoffMs = INITIAL_BACKOFF_MS;
        setStatus('live');
        if (needsReconnectSync) {
          needsReconnectSync = false;
          // Refresh balls/commentary, leaderboard, chat, and predictions missed while offline.
          syncAfterReconnect();
        }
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
          setStatus('live');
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

        if (msg.type === 'commentary') {
          if (!Number.isInteger(msg.seq) || typeof msg.commentary !== 'string') {
            return;
          }
          // Buffer in case commentary arrives before its ball row finishes REST/WS rendering.
          pendingCommentary.set(msg.seq, msg.commentary);
          // Update only the matching ball's commentary; never advance lastSeq or duplicate balls.
          setBalls((prev) =>
            prev.map((item) =>
              item.seq === msg.seq
                ? { ...item, commentary: msg.commentary, commentaryPending: false }
                : item
            )
          );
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

        const bufferedCommentary = pendingCommentary.get(msg.seq);
        if (bufferedCommentary) {
          pendingCommentary.delete(msg.seq);
        }
        const resolvedCommentary = msg.commentary || bufferedCommentary || null;

        setBalls((prev) => {
          if (prev.some((item) => item.seq === msg.seq)) {
            return prev;
          }
          return [
            {
              ...msg,
              commentary: resolvedCommentary,
              commentaryPending: !resolvedCommentary,
              isNew: true,
            },
            ...prev,
          ].slice(0, MAX_FEED_BALLS);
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

    function handleOffline() {
      if (disposed) return;
      needsReconnectSync = true;
      clearTimeout(reconnectTimer);
      closeSocketCleanly();
      setStatus('offline');
    }

    function handleOnline() {
      if (disposed || !initialLoaded) return;
      backoffMs = INITIAL_BACKOFF_MS;
      setStatus('reconnecting');
      clearTimeout(reconnectTimer);
      connectWebSocket();
    }

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    async function init() {
      setLoading(true);
      setError(null);
      try {
        const [ballsRes, scorecardRes, lbResult, chatResult, predResult] = await Promise.all([
          fetchRecentBalls(matchId, 30, abortController.signal),
          fetchScorecard(matchId, abortController.signal),
          fetchLeaderboard(matchId, abortController.signal).catch(() => ({ leaderboard: [] })),
          fetchChatMessages(matchId, MAX_CHAT_MESSAGES, abortController.signal).catch(() => ({
            messages: [],
          })),
          tokenRef.current
            ? fetchMyPredictions(matchId, tokenRef.current, abortController.signal).catch(() => ({
                predictions: [],
              }))
            : Promise.resolve({ predictions: [] }),
        ]);

        if (disposed) return;

        const recentBalls = ballsRes.balls || [];
        lastSeq = recentBalls.length ? recentBalls[recentBalls.length - 1].seq : 0;

        // API returns seq ascending; reverse so newest delivery appears at the top.
        setBalls(mergeFeedBalls([], [...recentBalls].reverse(), pendingCommentary));
        setMatch(scorecardRes.match);
        setInnings(scorecardRes.innings);
        setLeaderboard(lbResult.leaderboard || []);
        setChatMessages((chatResult.messages || []).slice(-MAX_CHAT_MESSAGES));
        setMyPredictions(predResult.predictions || []);
        setLoading(false);
        initialLoaded = true;

        connectWebSocket();
      } catch (err) {
        if (disposed || err.name === 'AbortError') return;
        setError(err.message || 'Could not load match data');
        setLoading(false);
      }
    }

    init();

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

  return {
    balls,
    match,
    innings,
    leaderboard,
    myPredictions,
    chatMessages,
    status,
    loading,
    error,
    retry: () => setAttempt((prev) => prev + 1),
    refreshMyPredictions,
    appendLocalPrediction,
    appendLocalChatMessage,
  };
}

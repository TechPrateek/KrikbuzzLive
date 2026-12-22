import { useEffect, useState } from 'react';
import { WS_URL, fetchRecentBalls, fetchScorecard } from './api';

const MAX_FEED_BALLS = 60;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 10000;
const SCORECARD_DEBOUNCE_MS = 300;

export function useMatchFeed(matchId) {
  const [balls, setBalls] = useState([]);
  const [match, setMatch] = useState(null);
  const [innings, setInnings] = useState(null);
  const [status, setStatus] = useState(
    typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'reconnecting'
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // Guards against stale async callbacks and React StrictMode double-mount leaks.
    let disposed = false;
    let initialLoaded = false;
    let ws = null;
    let reconnectTimer = null;
    let scorecardTimer = null;
    let backoffMs = INITIAL_BACKOFF_MS;
    let lastSeq = 0;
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

    function scheduleScorecardRefresh() {
      clearTimeout(scorecardTimer);
      // Debounce bursts of replayed balls into one /scorecard request.
      scorecardTimer = setTimeout(refreshScorecard, SCORECARD_DEBOUNCE_MS);
    }

    function scheduleReconnect() {
      if (disposed) return;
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

        if (msg.type !== 'ball') {
          return;
        }

        // Ignore duplicates that overlap between initial REST load and WS replay.
        if (msg.seq <= lastSeq) {
          return;
        }
        lastSeq = msg.seq;

        setBalls((prev) => {
          if (prev.some((item) => item.seq === msg.seq)) {
            return prev;
          }
          return [{ ...msg, isNew: true }, ...prev].slice(0, MAX_FEED_BALLS);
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
        const [ballsRes, scorecardRes] = await Promise.all([
          fetchRecentBalls(matchId, 30, abortController.signal),
          fetchScorecard(matchId, abortController.signal),
        ]);

        if (disposed) return;

        const recentBalls = ballsRes.balls || [];
        lastSeq = recentBalls.length ? recentBalls[recentBalls.length - 1].seq : 0;

        // API returns seq ascending; reverse so newest delivery appears at the top.
        setBalls([...recentBalls].reverse().slice(0, MAX_FEED_BALLS));
        setMatch(scorecardRes.match);
        setInnings(scorecardRes.innings);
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
  }, [matchId, attempt]);

  return {
    balls,
    match,
    innings,
    status,
    loading,
    error,
    retry: () => setAttempt((prev) => prev + 1),
  };
}

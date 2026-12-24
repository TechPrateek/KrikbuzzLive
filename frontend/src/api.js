const rawApiUrl = import.meta.env.VITE_API_URL || 'http://localhost:4000';
export const API_URL = rawApiUrl.replace(/\/+$/, '');
// Derive ws:// or wss:// directly from the configured HTTP(S) API URL.
export const WS_URL = API_URL.replace(/^http/i, 'ws');

const AUTH_STORAGE_KEY = 'krikbuzz_auth';

async function request(path, options = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function login(email, password) {
  return request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function signup(email, password, name) {
  return request('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ email, password, name }),
  });
}

export function fetchRecentBalls(matchId, last = 30, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/balls?last=${last}`, { signal });
}

export function fetchScorecard(matchId, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/scorecard`, { signal });
}

export function fetchLeaderboard(matchId, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`, { signal });
}

export function fetchMyPredictions(matchId, token, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/predictions/mine`, {
    headers: authHeaders(token),
    signal,
  });
}

export function submitPrediction(matchId, token, { innings, over, bucket }) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ innings, over, bucket }),
  });
}

export function fetchChatMessages(matchId, last = 50, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/chat?last=${last}`, { signal });
}

export function postChatMessage(matchId, token, text) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ text }),
  });
}

export function askMatch(matchId, question) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: 'POST',
    body: JSON.stringify({ question }),
  });
}

export function fetchInningsSummaries(matchId, { limit = 6, signal } = {}) {
  return request(
    `/api/matches/${encodeURIComponent(matchId)}/innings-summaries?limit=${limit}`,
    { signal }
  );
}

export function fetchVapidPublicKey(matchId, token, signal) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/push/vapid-public-key`, {
    headers: authHeaders(token),
    signal,
  });
}

export function fetchPushStatus(matchId, token, endpoint = null, signal) {
  const qs = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
  return request(`/api/matches/${encodeURIComponent(matchId)}/push/status${qs}`, {
    headers: authHeaders(token),
    signal,
  });
}

export function subscribeWicketAlerts(matchId, token, subscription) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/push/subscribe`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ subscription }),
  });
}

export function unsubscribeWicketAlerts(matchId, token, endpoint = null) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/push/subscribe`, {
    method: 'DELETE',
    headers: authHeaders(token),
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
}

export function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.token && parsed.user) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredAuth(auth) {
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth));
  } catch {
    // Ignore storage errors (e.g. private browsing quota) so login still works in memory.
  }
}

export function clearStoredAuth() {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors on logout.
  }
}

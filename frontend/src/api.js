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
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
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

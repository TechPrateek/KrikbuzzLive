import { useEffect, useState } from 'react';
import { login, signup } from '../api';
import { loadOfflineSnapshot } from '../offlineScorecard';
import Scoreboard from './Scoreboard';

export default function AuthScreen({ onAuthenticated, installState }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [cachedSnapshot] = useState(() => loadOfflineSnapshot('demo'));

  useEffect(() => {
    function handleOnline() {
      setIsOnline(true);
    }
    function handleOffline() {
      setIsOnline(false);
    }
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const isSignup = mode === 'signup';

  function validateForm() {
    if (isSignup && !name.trim()) {
      return 'Please enter your name.';
    }
    if (!email.trim() || !email.includes('@')) {
      return 'Please enter a valid email address.';
    }
    if (password.length < 6) {
      return 'Password must be at least 6 characters.';
    }
    return '';
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (!isOnline) {
      setError('Internet connection is required to sign in or create an account.');
      return;
    }

    const validationError = validateForm();
    if (validationError) {
      setError(validationError);
      return;
    }

    setError('');
    setSubmitting(true);

    try {
      const data = isSignup
        ? await signup(email.trim(), password, name.trim())
        : await login(email.trim(), password);
      onAuthenticated(data);
    } catch (err) {
      setError(err.message || 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  }

  function switchMode(nextMode) {
    if (nextMode === mode) return;
    setMode(nextMode);
    setError('');
  }

  function fillDemoFan() {
    setMode('login');
    setEmail('fan@krikbuzz.test');
    setPassword('Fan@123');
    setError('');
  }

  return (
    <main className="page-shell auth-shell">
      <div className="auth-layout">
        <section className="card auth-hero" aria-label="About Krikbuzz Live">
          <div className="brand-lockup">
            <span className="brand-emblem" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="9" />
                <path d="M8.5 5.5c2.2 3.8 2.2 9.2 0 13" />
                <path d="M15.5 5.5c-2.2 3.8-2.2 9.2 0 13" />
              </svg>
            </span>
            <div>
              <p className="brand-tag">Krikbuzz Live</p>
              <p className="brand-subtitle">Real-time Match Centre</p>
            </div>
          </div>

          <h1 className="auth-hero-title">Ball-by-ball cricket telemetry, predictions &amp; live fan room.</h1>
          <p className="muted-text">
            Follow every simulated delivery over low-latency WebSockets, predict over runs to climb
            the fan leaderboard, chat live, and query stored match facts.
          </p>

          <ul className="auth-feature-list">
            <li>Live scorecard with ball-by-ball timeline &amp; commentary</li>
            <li>Over-run predictions with automatic post-over scoring</li>
            <li>Database-grounded Ask the Match assistant</li>
            <li>Offline PWA scorecard snapshot support</li>
          </ul>
        </section>

        <section className="card auth-card" aria-labelledby="auth-heading">
          <div className="header-top">
            <div>
              <p className="section-eyebrow">{isSignup ? 'Join Match Room' : 'Fan Access'}</p>
              <h2 id="auth-heading" className="auth-card-title">
                {isSignup ? 'Create fan account' : 'Sign in to match centre'}
              </h2>
            </div>
            {installState?.canInstall && (
              <button
                type="button"
                className="btn-secondary btn-small"
                onClick={installState.promptInstall}
              >
                Install App
              </button>
            )}
          </div>

          <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={!isSignup}
              className={`auth-tab${!isSignup ? ' auth-tab--active' : ''}`}
              onClick={() => switchMode('login')}
            >
              Sign in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isSignup}
              className={`auth-tab${isSignup ? ' auth-tab--active' : ''}`}
              onClick={() => switchMode('signup')}
            >
              Create account
            </button>
          </div>

          {!isOnline && (
            <p className="offline-notice" role="status">
              <strong>OFFLINE:</strong> Internet connection required to sign in. You can view the
              last saved public scorecard below without logging in.
            </p>
          )}

          <form onSubmit={handleSubmit} className="auth-form" noValidate>
            {isSignup && (
              <div className="field">
                <label htmlFor="auth-name">Full name</label>
                <input
                  id="auth-name"
                  type="text"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Aarav Sharma"
                  disabled={!isOnline || submitting}
                  required
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="auth-email">Email</label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="fan@krikbuzz.test"
                disabled={!isOnline || submitting}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="auth-password">Password</label>
              <div className="password-input-wrap">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={isSignup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimum 6 characters"
                  disabled={!isOnline || submitting}
                  required
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  aria-pressed={showPassword}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((prev) => !prev)}
                  disabled={!isOnline || submitting}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            {error && (
              <p className="error-banner" role="alert">
                {error}
              </p>
            )}

            <button type="submit" className="btn-primary btn-full" disabled={!isOnline || submitting}>
              {!isOnline
                ? 'Sign in unavailable offline'
                : submitting
                  ? isSignup
                    ? 'Creating account...'
                    : 'Signing in...'
                  : isSignup
                    ? 'Create fan account'
                    : 'Enter match centre'}
            </button>
          </form>

          {!isSignup && (
            <div className="demo-login-box">
              <div>
                <p className="demo-login-title">Demo fan account</p>
                <p className="demo-login-creds">
                  <code>fan@krikbuzz.test</code> / <code>Fan@123</code>
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary btn-small"
                onClick={fillDemoFan}
                disabled={!isOnline || submitting}
              >
                Use demo login
              </button>
            </div>
          )}
        </section>
      </div>

      {!isOnline && (
        <section aria-label="Offline public scorecard">
          {cachedSnapshot ? (
            <Scoreboard
              match={{
                id: cachedSnapshot.matchId,
                team_a: cachedSnapshot.teamA,
                team_b: cachedSnapshot.teamB,
                status: cachedSnapshot.status,
              }}
              innings={cachedSnapshot.innings}
              balls={cachedSnapshot.balls}
              loading={false}
              isOffline={true}
              isCachedView={true}
              status="offline"
              snapshotUpdatedAt={cachedSnapshot.updatedAt}
              matchTitle={`${cachedSnapshot.teamA} vs ${cachedSnapshot.teamB}`}
            />
          ) : (
            <div className="card">
              <h2 className="section-title">Offline Scorecard</h2>
              <p className="muted-text">
                No saved scorecard is available yet. Visit Krikbuzz Live once while connected to
                the internet to save the latest public scorecard for offline viewing.
              </p>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

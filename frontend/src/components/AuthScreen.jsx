import { useEffect, useState } from 'react';
import { login, signup } from '../api';
import { loadOfflineSnapshot } from '../offlineScorecard';
import Scoreboard from './Scoreboard';

export default function AuthScreen({ onAuthenticated, installState }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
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

  async function handleSubmit(event) {
    event.preventDefault();
    if (!isOnline) {
      setError('Internet connection is required to sign in or create an account.');
      return;
    }

    setError('');
    setSubmitting(true);

    try {
      const data = isSignup
        ? await signup(email, password, name)
        : await login(email, password);
      onAuthenticated(data);
    } catch (err) {
      setError(err.message || 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  }

  function toggleMode() {
    setMode((prev) => (prev === 'login' ? 'signup' : 'login'));
    setError('');
  }

  return (
    <main className="page-shell auth-shell">
      <section className="card auth-card" aria-labelledby="auth-heading">
        <div className="header-top">
          <div>
            <p className="brand-tag">Krikbuzz Live</p>
            <h1 id="auth-heading">{isSignup ? 'Create fan account' : 'Sign in to watch'}</h1>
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

        <p className="muted-text">
          {isSignup
            ? 'Join the live match centre in seconds.'
            : 'Follow ball-by-ball action as it happens.'}
        </p>

        {!isOnline && (
          <p className="offline-notice" role="status">
            <strong>OFFLINE:</strong> Internet connection required to sign in. You can view the
            last saved public scorecard below without logging in.
          </p>
        )}

        <form onSubmit={handleSubmit} className="auth-form" noValidate>
          {isSignup && (
            <div className="field">
              <label htmlFor="auth-name">Name</label>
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
            <input
              id="auth-password"
              type="password"
              autoComplete={isSignup ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Minimum 6 characters"
              disabled={!isOnline || submitting}
              required
            />
          </div>

          {error && (
            <p className="error-banner" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="btn-primary" disabled={!isOnline || submitting}>
            {!isOnline
              ? 'Sign in unavailable offline'
              : submitting
                ? isSignup
                  ? 'Creating account...'
                  : 'Signing in...'
                : isSignup
                  ? 'Create account'
                  : 'Sign in'}
          </button>
        </form>

        <div className="auth-switch">
          <span className="muted-text">
            {isSignup ? 'Already have an account?' : 'New to Krikbuzz Live?'}
          </span>
          <button type="button" className="btn-link" onClick={toggleMode}>
            {isSignup ? 'Sign in instead' : 'Create an account'}
          </button>
        </div>
      </section>

      {!isOnline && (
        <section aria-label="Offline public scorecard">
          {cachedSnapshot ? (
            <Scoreboard
              innings={cachedSnapshot.innings}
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

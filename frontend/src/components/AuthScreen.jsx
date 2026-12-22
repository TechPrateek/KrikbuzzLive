import { useState } from 'react';
import { login, signup } from '../api';

export default function AuthScreen({ onAuthenticated }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const isSignup = mode === 'signup';

  async function handleSubmit(event) {
    event.preventDefault();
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
        <p className="brand-tag">Krikbuzz Live</p>
        <h1 id="auth-heading">{isSignup ? 'Create fan account' : 'Sign in to watch'}</h1>
        <p className="muted-text">
          {isSignup
            ? 'Join the live match centre in seconds.'
            : 'Follow ball-by-ball action as it happens.'}
        </p>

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
              required
            />
          </div>

          {error && (
            <p className="error-banner" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="btn-primary" disabled={submitting}>
            {submitting
              ? isSignup
                ? 'Creating account...'
                : 'Signing in...'
              : isSignup
                ? 'Sign up'
                : 'Log in'}
          </button>
        </form>

        <div className="auth-footer">
          <button type="button" className="btn-link" onClick={toggleMode}>
            {isSignup ? 'Already have an account? Log in' : 'New here? Create an account'}
          </button>
          <p className="hint-text">Demo fan: fan@krikbuzz.test / Fan@123</p>
        </div>
      </section>
    </main>
  );
}

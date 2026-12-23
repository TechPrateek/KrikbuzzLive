import { useState } from 'react';
import { clearStoredAuth, loadStoredAuth, saveStoredAuth } from './api';
import AuthScreen from './components/AuthScreen';
import MatchScreen from './components/MatchScreen';

export default function App() {
  const [auth, setAuth] = useState(() => loadStoredAuth());

  function handleAuthenticated(data) {
    saveStoredAuth(data);
    setAuth(data);
  }

  function handleLogout() {
    clearStoredAuth();
    setAuth(null);
  }

  if (!auth) {
    return <AuthScreen onAuthenticated={handleAuthenticated} />;
  }

  return <MatchScreen user={auth.user} token={auth.token} onLogout={handleLogout} />;
}

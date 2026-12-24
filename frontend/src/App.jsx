import { useCallback, useState } from 'react';
import { clearStoredAuth, loadStoredAuth, saveStoredAuth } from './api';
import { useInstallPrompt } from './useInstallPrompt';
import AuthScreen from './components/AuthScreen';
import MatchScreen from './components/MatchScreen';

export default function App() {
  const [auth, setAuth] = useState(() => loadStoredAuth());
  const installState = useInstallPrompt();

  const handleAuthenticated = useCallback((data) => {
    saveStoredAuth(data);
    setAuth(data);
  }, []);

  const handleLogout = useCallback(() => {
    clearStoredAuth();
    setAuth(null);
  }, []);

  if (!auth) {
    return (
      <AuthScreen
        onAuthenticated={handleAuthenticated}
        installState={installState}
      />
    );
  }

  return (
    <MatchScreen
      user={auth.user}
      token={auth.token}
      onLogout={handleLogout}
      installState={installState}
    />
  );
}

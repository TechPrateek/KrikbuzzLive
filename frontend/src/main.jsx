import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

// Capture installability prompt early so components mounted later can trigger it.
if (typeof window !== 'undefined') {
  window.__krikbuzzInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    window.__krikbuzzInstallPrompt = event;
    window.dispatchEvent(new CustomEvent('krikbuzz-install-available'));
  });
}

// Register the Service Worker ONLY in production builds so dev Vite assets are never cached.
if (import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Keep app usable even if Service Worker registration fails in restricted contexts.
    });
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);

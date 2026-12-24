import { useEffect, useState } from 'react';

function isStandaloneMode() {
  if (typeof window === 'undefined') return false;
  return (
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true
  );
}

function detectIosSafari() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iphone|ipad|ipod/i.test(ua);
  const isSafari = /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
  return isIos && isSafari;
}

export function useInstallPrompt() {
  const [deferredPrompt, setDeferredPrompt] = useState(() =>
    typeof window !== 'undefined' ? window.__krikbuzzInstallPrompt || null : null
  );
  const [isInstalled, setIsInstalled] = useState(() => isStandaloneMode());
  const [iosTipDismissed, setIosTipDismissed] = useState(false);

  useEffect(() => {
    function syncFromWindow() {
      if (window.__krikbuzzInstallPrompt) {
        setDeferredPrompt(window.__krikbuzzInstallPrompt);
      }
    }

    function handleBeforeInstall(event) {
      event.preventDefault();
      window.__krikbuzzInstallPrompt = event;
      setDeferredPrompt(event);
    }

    function handleAppInstalled() {
      window.__krikbuzzInstallPrompt = null;
      setDeferredPrompt(null);
      setIsInstalled(true);
    }

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('krikbuzz-install-available', syncFromWindow);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('krikbuzz-install-available', syncFromWindow);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  async function promptInstall() {
    const promptEvent = deferredPrompt || window.__krikbuzzInstallPrompt;
    if (!promptEvent) return;

    await promptEvent.prompt();
    const choice = await promptEvent.userChoice.catch(() => null);
    window.__krikbuzzInstallPrompt = null;
    setDeferredPrompt(null);

    if (choice && choice.outcome === 'accepted') {
      setIsInstalled(true);
    }
  }

  const canInstall = Boolean(deferredPrompt) && !isInstalled;
  const showIosTip = !canInstall && !isInstalled && !iosTipDismissed && detectIosSafari();

  return {
    canInstall,
    isInstalled,
    promptInstall,
    showIosTip,
    dismissIosTip: () => setIosTipDismissed(true),
  };
}

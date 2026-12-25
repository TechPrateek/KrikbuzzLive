import { useEffect, useState } from 'react';
import {
  fetchPushStatus,
  fetchVapidPublicKey,
  subscribeWicketAlerts,
  unsubscribeWicketAlerts,
} from '../api';
import {
  getNotificationStatusCopy,
  isIosBrowser,
  isPushSupported,
  isStandaloneMode,
  urlBase64ToUint8Array,
} from '../push';

export default function WicketAlerts({ matchId = 'demo', token, isOffline = false }) {
  const supported = isPushSupported();
  const [status, setStatus] = useState(() => {
    if (!supported) return 'unsupported';
    if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
      return 'denied';
    }
    return 'idle';
  });
  const [errorDetail, setErrorDetail] = useState('');
  const [busy, setBusy] = useState(false);

  const needsIosInstall = isIosBrowser() && !isStandaloneMode();

  useEffect(() => {
    if (!supported || !token || isOffline) {
      return;
    }

    let cancelled = false;

    async function syncStatus() {
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
          if (!cancelled) setStatus('denied');
          return;
        }

        const keyRes = await fetchVapidPublicKey(matchId, token);
        if (cancelled) return;
        if (!keyRes.enabled || !keyRes.publicKey) {
          setStatus('unconfigured');
          return;
        }

        let endpoint = null;
        if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
          const reg = await navigator.serviceWorker.getRegistration('/');
          const existing = reg ? await reg.pushManager.getSubscription() : null;
          endpoint = existing ? existing.endpoint : null;
        }

        const statusRes = await fetchPushStatus(matchId, token, endpoint);
        if (cancelled) return;
        if (statusRes.subscribed && endpoint) {
          setStatus('enabled');
        } else if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
          setStatus('denied');
        } else {
          setStatus('idle');
        }
      } catch {
        // Keep current status quietly if background status check fails.
      }
    }

    void syncStatus();
    return () => {
      cancelled = true;
    };
  }, [matchId, token, supported, isOffline]);

  async function handleEnable() {
    if (!supported || isOffline || busy || !token) return;
    setBusy(true);
    setErrorDetail('');

    try {
      const keyRes = await fetchVapidPublicKey(matchId, token);
      if (!keyRes.enabled || !keyRes.publicKey) {
        setStatus('unconfigured');
        return;
      }

      // Request notification permission strictly inside an explicit user click handler.
      const permission = await Notification.requestPermission();
      if (permission === 'denied') {
        setStatus('denied');
        return;
      }
      if (permission !== 'granted') {
        setStatus('idle');
        return;
      }

      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey),
        });
      }

      await subscribeWicketAlerts(matchId, token, subscription.toJSON());
      setStatus('enabled');
    } catch (err) {
      setErrorDetail(err.message || 'Could not enable wicket alerts.');
      setStatus('error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    if (isOffline || busy || !token) return;
    setBusy(true);
    setErrorDetail('');

    try {
      let endpoint = null;
      if (supported && navigator.serviceWorker) {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const existing = reg ? await reg.pushManager.getSubscription() : null;
        if (existing) {
          endpoint = existing.endpoint;
          await existing.unsubscribe().catch(() => {});
        }
      }

      await unsubscribeWicketAlerts(matchId, token, endpoint);
      setStatus('idle');
    } catch (err) {
      setErrorDetail(err.message || 'Could not disable wicket alerts.');
      setStatus('error');
    } finally {
      setBusy(false);
    }
  }

  const copy = getNotificationStatusCopy(status, errorDetail);
  const canToggle = !isOffline && !busy && status !== 'unsupported' && status !== 'denied' && status !== 'unconfigured';

  return (
    <section className="card wicket-alerts-card" aria-label="Wicket push notifications">
      <div className="wicket-alerts-left">
        <span className={`wicket-bell wicket-bell--${copy.tone}`} aria-hidden="true">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          </svg>
        </span>
        <div>
          <div className="wicket-alerts-title-row">
            <h2 className="wicket-alerts-title">Wicket Alerts</h2>
            {status !== 'idle' && (
              <span className={`wicket-status-pill wicket-status-pill--${copy.tone}`}>
                {copy.label}
              </span>
            )}
          </div>
          <p className="wicket-alerts-detail">
            {isOffline
              ? 'Internet connection required to change wicket alert settings.'
              : copy.detail}
          </p>
          {needsIosInstall && (
            <p className="wicket-alerts-note">
              On iPhone/iPad Safari, add Krikbuzz Live to your Home Screen first to enable Web Push alerts.
            </p>
          )}
        </div>
      </div>

      <div className="wicket-alerts-action">
        {status === 'enabled' ? (
          <button
            type="button"
            className="btn-secondary btn-small"
            disabled={isOffline || busy}
            onClick={handleDisable}
          >
            {busy ? 'Updating...' : 'Disable notifications'}
          </button>
        ) : (
          <button
            type="button"
            className="btn-primary btn-small"
            disabled={!canToggle}
            onClick={handleEnable}
          >
            {busy ? 'Enabling...' : 'Enable wicket alerts'}
          </button>
        )}
      </div>
    </section>
  );
}

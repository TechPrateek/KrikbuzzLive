export function isPushSupported(
  win = typeof window !== 'undefined' ? window : null,
  nav = typeof navigator !== 'undefined' ? navigator : null
) {
  return Boolean(
    win &&
      nav &&
      'serviceWorker' in nav &&
      'PushManager' in win &&
      'Notification' in win &&
      typeof win.Notification.requestPermission === 'function'
  );
}

export function isIosBrowser(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  return /iphone|ipad|ipod/i.test(nav.userAgent || '');
}

export function isStandaloneMode(win = typeof window !== 'undefined' ? window : null, nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!win) return false;
  const mediaMatch =
    typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches;
  return Boolean(mediaMatch || (nav && nav.standalone));
}

// Convert a base64url VAPID public key string into the Uint8Array required by PushManager.subscribe().
export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export function getNotificationStatusCopy(status, customError = '') {
  switch (status) {
    case 'enabled':
      return {
        label: 'Notifications enabled',
        detail: 'You will receive browser push alerts when a wicket falls.',
        tone: 'live',
      };
    case 'denied':
      return {
        label: 'Permission denied',
        detail: 'Enable notifications for this site in your browser settings to receive wicket alerts.',
        tone: 'warn',
      };
    case 'unsupported':
      return {
        label: 'Unsupported browser',
        detail: 'Web Push notifications are unavailable in this browser.',
        tone: 'muted',
      };
    case 'unconfigured':
      return {
        label: 'Wicket alerts unavailable',
        detail: 'Push notifications are not configured on the server yet.',
        tone: 'muted',
      };
    case 'error':
      return {
        label: 'Subscription error',
        detail: customError || 'Could not update wicket alert settings. Please try again.',
        tone: 'warn',
      };
    default:
      return {
        label: 'Enable wicket alerts',
        detail: 'Get instant browser alerts with batter, bowler, and live score on every wicket.',
        tone: 'idle',
      };
  }
}

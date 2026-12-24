import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getNotificationStatusCopy,
  isPushSupported,
  urlBase64ToUint8Array,
} from '../src/push.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

describe('Web Push frontend helpers and service worker handlers', () => {
  it('detects Push API support accurately', () => {
    assert.equal(isPushSupported({}, {}), false);
    assert.equal(
      isPushSupported(
        {
          PushManager: function () {},
          Notification: { requestPermission: async () => 'granted' },
        },
        { serviceWorker: {} }
      ),
      true
    );
  });

  it('converts base64url VAPID public keys into Uint8Array', () => {
    const bytes = urlBase64ToUint8Array('AQAB');
    assert.ok(bytes instanceof Uint8Array);
    assert.deepEqual(Array.from(bytes), [1, 0, 1]);
  });

  it('returns clear UI copy for every notification state', () => {
    assert.equal(getNotificationStatusCopy('idle').label, 'Enable wicket alerts');
    assert.equal(getNotificationStatusCopy('enabled').label, 'Notifications enabled');
    assert.equal(getNotificationStatusCopy('denied').label, 'Permission denied');
    assert.equal(getNotificationStatusCopy('unsupported').label, 'Unsupported browser');
    assert.equal(getNotificationStatusCopy('error', 'Bad endpoint').detail, 'Bad endpoint');
  });

  it('includes push and notificationclick handlers in built dist/sw.js without breaking offline caching rules', () => {
    const swPath = path.join(frontendRoot, 'dist', 'sw.js');
    assert.equal(fs.existsSync(swPath), true, 'Run npm run build before running push.test.mjs');
    const swCode = fs.readFileSync(swPath, 'utf8');

    assert.match(swCode, /addEventListener\('push'/);
    assert.match(swCode, /showNotification/);
    assert.match(swCode, /\/icons\/icon-192\.png/);
    assert.match(swCode, /addEventListener\('notificationclick'/);
    assert.match(swCode, /openWindow/);
    // Confirm existing offline security exclusions remain intact.
    assert.match(swCode, /request\.method !== 'GET'/);
    assert.match(swCode, /request\.headers\.has\('authorization'\)/);
    assert.match(swCode, /url\.pathname\.startsWith\('\/api\/'\)/);
  });
});

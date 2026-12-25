import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadOfflineSnapshot,
  saveOfflineSnapshot,
  isNewerSnapshot,
  parseAndValidateSnapshot,
} from '../src/offlineScorecard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };
}

const sampleMatch = { id: 'demo', team_a: 'India', team_b: 'Australia', status: 'live' };
const sampleInnings = (runs1 = 24, legalBalls1 = 18) => [
  {
    innings: 1,
    runs: runs1,
    wickets: 1,
    legalBalls: legalBalls1,
    overs: `${Math.floor(legalBalls1 / 6)}.${legalBalls1 % 6}`,
    runRate: legalBalls1 ? Number((runs1 / (legalBalls1 / 6)).toFixed(2)) : 0,
    topScorer: { name: 'Rohit Sharma', runs: 16 },
  },
  {
    innings: 2,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    topScorer: null,
  },
];

describe('offlineScorecard storage and monotonic freshness guard', () => {
  it('saves public scorecard fields + up to 30 public balls and handles corruption safely', () => {
    const storage = createMemoryStorage();
    const balls = Array.from({ length: 35 }, (_, i) => ({
      seq: i + 1,
      match_id: 'demo',
      cycle: 2,
      innings: 1,
      over: Math.floor(i / 6),
      ball_in_over: (i % 6) + 1,
      batter: 'Rohit Sharma',
      bowler: 'Mitchell Starc',
      runs: 1,
      extra_type: null,
      extra_runs: 0,
      is_wicket: false,
      is_legal: true,
      commentary: 'Single.',
      secretToken: 'must-be-stripped',
    }));

    const saved = saveOfflineSnapshot(
      {
        match: sampleMatch,
        innings: sampleInnings(35, 35),
        cycle: 2,
        latestSeq: 35,
        balls,
      },
      storage
    );

    assert.equal(saved.matchId, 'demo');
    assert.equal(saved.teamA, 'India');
    assert.equal(saved.teamB, 'Australia');
    assert.equal(saved.cycle, 2);
    assert.equal(saved.runs, 35);
    assert.equal(saved.latestSeq, 35);
    assert.equal(saved.balls.length, 30);
    assert.equal(saved.balls[0].seq, 35);
    assert.equal('secretToken' in saved.balls[0], false);

    // Corrupted JSON returns null cleanly and removes bad entry.
    storage.setItem('krikbuzz_offline_snapshot_v1:demo', '{corrupted json');
    assert.equal(loadOfflineSnapshot('demo', storage), null);
    assert.equal(storage.getItem('krikbuzz_offline_snapshot_v1:demo'), null);
    assert.equal(parseAndValidateSnapshot('{"matchId":"other"}', 'demo'), null);
  });

  it('prevents older cycle or older seq snapshots from overwriting newer match data', () => {
    const storage = createMemoryStorage();
    saveOfflineSnapshot(
      {
        match: sampleMatch,
        innings: sampleInnings(40, 24),
        cycle: 2,
        latestSeq: 120,
        balls: [],
      },
      storage
    );

    // Older cycle rejected.
    saveOfflineSnapshot(
      {
        match: sampleMatch,
        innings: sampleInnings(99, 60),
        cycle: 1,
        latestSeq: 200,
        balls: [],
      },
      storage
    );
    let loaded = loadOfflineSnapshot('demo', storage);
    assert.equal(loaded.cycle, 2);
    assert.equal(loaded.latestSeq, 120);

    // Older seq within same cycle rejected.
    saveOfflineSnapshot(
      {
        match: sampleMatch,
        innings: sampleInnings(10, 6),
        cycle: 2,
        latestSeq: 90,
        balls: [],
      },
      storage
    );
    loaded = loadOfflineSnapshot('demo', storage);
    assert.equal(loaded.latestSeq, 120);

    // Newer cycle accepted.
    assert.equal(
      isNewerSnapshot({ cycle: 3, latestSeq: 1, innings: sampleInnings(1, 1) }, loaded),
      true
    );
    saveOfflineSnapshot(
      {
        match: sampleMatch,
        innings: sampleInnings(4, 1),
        cycle: 3,
        latestSeq: 121,
        balls: [],
      },
      storage
    );
    loaded = loadOfflineSnapshot('demo', storage);
    assert.equal(loaded.cycle, 3);
    assert.equal(loaded.latestSeq, 121);
  });
});

describe('PWA production manifest and generated service worker', () => {
  it('validates dist/manifest.webmanifest, icons, and dist/sw.js after build', () => {
    const distDir = path.join(frontendRoot, 'dist');
    const manifestPath = path.join(distDir, 'manifest.webmanifest');
    const swPath = path.join(distDir, 'sw.js');

    assert.equal(fs.existsSync(manifestPath), true, 'Run npm run build before running pwa.test.mjs');
    assert.equal(fs.existsSync(swPath), true, 'Expected dist/sw.js to be generated');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'Krikbuzz Live');
    assert.equal(manifest.short_name, 'Krikbuzz');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.theme_color, '#111111');
    assert.equal(manifest.background_color, '#111111');

    const sizes = manifest.icons.map((i) => `${i.sizes}:${i.purpose}`);
    assert.ok(sizes.includes('192x192:any'));
    assert.ok(sizes.includes('512x512:any'));
    assert.ok(sizes.includes('512x512:maskable'));

    for (const icon of manifest.icons) {
      const iconFile = path.join(distDir, icon.src.replace(/^\//, ''));
      assert.equal(fs.existsSync(iconFile), true, `Missing icon ${icon.src}`);
    }

    const swCode = fs.readFileSync(swPath, 'utf8');
    assert.match(swCode, /const CACHE_PREFIX = 'krikbuzz-shell-'/);
    assert.match(swCode, /\/index\.html/);
    assert.match(swCode, /\/assets\/index-/);
    assert.match(swCode, /request\.method !== 'GET'/);
    assert.match(swCode, /request\.headers\.has\('authorization'\)/);
    assert.match(swCode, /url\.pathname\.startsWith\('\/api\/'\)/);
  });
});

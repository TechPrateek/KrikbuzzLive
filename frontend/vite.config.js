import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function collectStaticPaths(rootDir, currentDir = rootDir) {
  const results = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectStaticPaths(rootDir, fullPath));
    } else if (entry.name !== 'sw.js') {
      const rel = '/' + path.relative(rootDir, fullPath).replace(/\\/g, '/');
      results.push({ rel, fullPath });
    }
  }
  return results;
}

// Emits a minimal, versioned Service Worker into dist/ only for production builds.
function krikbuzzPwaPlugin() {
  let outDir = 'dist';

  return {
    name: 'krikbuzz-pwa-sw',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;

      const files = collectStaticPaths(outDir);
      const hash = createHash('sha256');
      for (const file of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
        hash.update(file.rel);
        hash.update(fs.readFileSync(file.fullPath));
      }

      const version = hash.digest('hex').slice(0, 10);
      const precacheUrls = Array.from(
        new Set(['/', ...files.map((f) => f.rel)])
      ).sort();

      const swSource = `// Auto-generated at build time by vite.config.js (version ${version}).
const CACHE_PREFIX = 'krikbuzz-shell-';
const CACHE_NAME = CACHE_PREFIX + '${version}';
const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  // Activate updated deployments immediately instead of stranding users on old bundles.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests, authenticated calls, API routes, or WebSockets.
  if (request.method !== 'GET') return;
  if (request.headers && request.headers.has('authorization')) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  // App navigations: prefer network so deploys update promptly, fall back to cached shell offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Versioned build assets & icons: serve from cache first, fall back to network.
  if (
    PRECACHE_URLS.includes(url.pathname) ||
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/')
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
    );
  }
});
`;

      fs.writeFileSync(path.join(outDir, 'sw.js'), swSource, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), krikbuzzPwaPlugin()],
});

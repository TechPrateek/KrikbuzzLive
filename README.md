# Krikbuzz Live

A real-time cricket match centre with live ball-by-ball scoreboard updates and WebSocket streaming.

## Live Demo

- **Frontend (Vercel):** https://frontend-sandy-zeta-affiiuywfj.vercel.app
- **Backend (Render):** https://krikbuzzlive-n72c.onrender.com
- **Health Check:** https://krikbuzzlive-n72c.onrender.com/api/health
- **Demo Fan Login:** `fan@krikbuzz.test` / `Fan@123`

> **Note:** The backend runs on Render's free tier, which spins down after 15 minutes of inactivity (~60s cold starts), and continuous 24/7 writes consume ~186 CU-hours/month against Neon's 100 CU-hours/month free tier limit. See **Known Hosting & AI Limitations** below for capacity math and always-on options.

## Technology Stack

- **Backend:** Node.js, Express (CommonJS), `ws` (WebSocketServer), `pg` (PostgreSQL pool without ORM), `bcryptjs`, `jsonwebtoken`, `dotenv`, `cors`
- **Database:** PostgreSQL (Neon managed PostgreSQL in production)
- **Frontend:** React 18, Vite 5, plain CSS design system, custom build-time Service Worker & PWA manifest (`dist/sw.js`, `manifest.webmanifest`)
- **AI Integration:** Google Gemini API (`gemini-3.5-flash-lite` via native `fetch` + `AbortController`, with configurable Groq fallback provider, PostgreSQL quota budgeting, reusable commentary caching, and deterministic local fallbacks)
- **Testing:** Built-in `node --test` (backend + frontend PWA suites) and `backend/scripts/load-test.js` (`50`-client WebSocket verification)

## Required Environment Variables

Create `.env` files from the `.env.example` templates before running locally (never commit `.env` files):

- **Backend (`backend/.env`):**
  - `PORT` — HTTP server port (defaults to `4000`)
  - `DATABASE_URL` — PostgreSQL connection string
  - `JWT_SECRET` — secret used to sign 7-day JWT tokens
  - `SIMULATOR_ENABLED` — set to `false` to disable automatic ball simulation (`true` by default)
  - `SIMULATOR_MODE` — `always-live` (default; starts on server startup and runs every 3s continuously) or `viewer-driven` (optional cost-saving mode that pauses 180s after the last viewer leaves)
  - `AI_ENABLED` — set to `false` to disable external LLM calls (`true` by default)
  - `AI_PROVIDER` — `gemini` (default) or `groq`
  - `AI_API_KEY` — server-side API key for the chosen provider (never expose in frontend)
  - `AI_MODEL` — model name (defaults to `gemini-3.5-flash-lite` for Gemini or `llama-3.1-8b-instant` for Groq)
  - `AI_TIMEOUT_MS` — per-request timeout in ms (defaults to `5000`)
  - `AI_COMMENTARY_BATCH_SIZE` — consecutive balls combined per AI commentary call (`3` by default; `1..5`)
  - `AI_COMMENTARY_BATCH_WAIT_MS` — max wait before flushing a partial commentary batch (`6500` ms default)
  - `AI_DAILY_REQUEST_LIMIT` — total application daily AI request budget (`450` default; leaves 50-request safety margin under Gemini's 500 RPD free-tier cap)
  - `AI_COMMENTARY_DAILY_LIMIT` — maximum daily AI calls spent on commentary (`300` default)
  - `AI_INTERACTIVE_RESERVED_REQUESTS` — daily quota reserved for chat moderation + Ask the Match (`150` default; prioritizes moderation > Ask > commentary)
  - `AI_COMMENTARY_CACHE_MAX_ENTRIES` — maximum cached reusable AI commentary lines in PostgreSQL (`2000` default)
  - `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` — optional admin credentials for `npm run seed` (required in `NODE_ENV=production` to seed an admin account; falls back to local test credentials only outside production)
- **Frontend (`frontend/.env`):**
  - `VITE_API_URL` — backend base URL (for example `http://localhost:4000`; WebSocket URL is derived from it)

## Local Setup

### 1. Backend
```bash
cd backend
npm install
cp .env.example .env
# Set DATABASE_URL and JWT_SECRET in backend/.env
npm run migrate
npm run seed
npm run dev
```
The backend runs on `http://localhost:4000` by default.

### 2. Frontend
```bash
cd frontend
npm install
cp .env.example .env
# Set VITE_API_URL=http://localhost:4000 in frontend/.env
npm run dev
```
The frontend runs on `http://localhost:5173`. It uses `useMatchFeed` over one WebSocket (`/ws`) to render the dark navy + emerald cricket dashboard (`Scoreboard`, `BallFeed`, `Predictions`, `Leaderboard`, `FanChat`, `AskMatch`), re-syncs missed state on reconnect, and caches the latest public scorecard for offline PWA viewing.

## API Endpoints

- `GET /api/health` — service health check (no database query)
- `POST /api/auth/signup` / `POST /api/auth/login` — fan signup and JWT login
- `GET /api/me` / `GET /api/admin-check` — auth and role verification endpoints
- `GET /api/matches` — list matches with current-innings scorecard
- `GET /api/matches/:id/balls?last=<1..200>` or `?since=<seq>` — fetch balls (`last` takes priority; default `?since=<seq>` returns all balls after `seq` in ascending order via indexed batched reads; optional `?limit=1..5000`)
- `GET /api/matches/:id/scorecard` — current cycle scorecard for innings 1 and 2
- `POST /api/matches/:id/simulate` — admin-only immediate simulation (`{ count: 1..60 }`, default `6`)
- `POST /api/matches/:id/predictions` — auth required; submit `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`) before over starts (`409` if locked or duplicate)
- `GET /api/matches/:id/predictions/mine` — auth required; list your predictions, points, and status (`pending`, `locked`, `scored`)
- `GET /api/matches/:id/leaderboard` — ranked users by total points, correct predictions, name, and user ID
- `POST /api/matches/:id/chat` — auth required; send `{ text }` (max 300 chars, 5 attempts / 10s -> `429`, 2-layer moderation -> `422` or `503` if AI unavailable)
- `GET /api/matches/:id/chat?last=50` — fetch recent chat messages in chronological order (`last` 1..200)
- `POST /api/matches/:id/ask` — ask a grounded question (`{ question }`, max 300 chars, rate-limited -> `429`); returns `{ answer }` computed strictly from stored PostgreSQL match facts

## Realtime (WebSocket)

- **URL:** `ws://localhost:4000/ws?matchId=<id>&since=<seq>` (`matchId` required; `since` defaults to `0`).
- **Messages:**
  - On connect: `{ "type": "hello", "matchId": "...", "lastSeq": <latest seq in DB> }`
  - On each ball: `{ "type": "ball", "seq": <integer>, ...all ball fields }`
  - On async commentary completion: `{ "type": "commentary", "matchId": "...", "seq": <integer>, "commentary": "..." }`
  - On leaderboard score change: `{ "type": "leaderboard", "matchId": "...", "leaderboard": [ ... ] }`
  - On accepted fan chat message: `{ "type": "chat", "id": ..., "match_id": "...", "user_id": ..., "user_name": "...", "text": "...", "created_at": "..." }`
- **4-step unlimited reconnect replay & timestamping:**
  1. Mark the new client as `replaying` and buffer incoming live balls for it (bounded buffer; backpressure protected at 1 MB).
  2. Send `{ type: "hello", matchId, lastSeq, serverTimeMs }` and query PostgreSQL in paginated batches of 500 (`seq > since`, ascending, no 5000-row cap) until caught up while tracking `lastSentSeq`.
  3. Sort and flush buffered live balls, skipping any with `seq <= lastSentSeq`.
  4. Mark the client `live` synchronously so future balls (`{ type: "ball", ..., publishedAtMs }`) send only when `seq > lastSentSeq`.

- **Production Load Test (`backend/scripts/load-test.js`):**
  ```bash
  cd backend
  node scripts/load-test.js --url https://krikbuzzlive-n72c.onrender.com --clients 50 --duration 60
  ```
  Verified 50 concurrent WebSocket clients over both 60s (`947/947`, `100%`) and 5-minute (`4,946/4,946`, `100%`) runs on Render (`37.1 ms` avg fan-out spread, `133.0 ms` avg offset-adjusted E2E latency, `0` missing, `0` duplicates, and gap-free 5-client + second reconnects). Full results are saved in [docs/LOAD_TEST_REPORT.md](docs/LOAD_TEST_REPORT.md).

## How the Simulator Works

1. **`always-live` mode (default):** Starts immediately when `index.js` starts (delivering ball 1 right away, then 1 ball every 3000ms), continues running even with 0 viewers, and transitions directly from innings 2 to the next `cycle` on the next scheduled tick without a 10s pause. *(Requires an always-on server process to stay continuous when idle.)*
2. **`viewer-driven` mode (optional `SIMULATOR_MODE=viewer-driven`):** Wakes on WebSocket connect or match REST requests (`GET /api/matches`, `/balls`, `/scorecard`), pauses after 180s with 0 viewers, and keeps a 10s pause after innings 2. `/api/health` never wakes the simulator or queries PostgreSQL in either mode.
3. Match state (`seq`, `cycle`, `innings`, legal balls, wickets) persists in PostgreSQL so restarts resume monotonically without duplicate `seq`, and transient DB errors never crash the interval loop.

## AI Commentary & Moderation

- **Provider:** Configured via `AI_PROVIDER=gemini` (`gemini-3.5-flash-lite` with `thinkingLevel: minimal`, default) or `AI_PROVIDER=groq` (`llama-3.1-8b-instant`), called via Node `fetch` with `AbortController` timeouts (`AI_TIMEOUT_MS`).
- **Persistent Daily Quota Manager (`aiQuota.js`):** Tracks `commentary`, `moderation`, and `ask` usage atomically in PostgreSQL (`ai_daily_quota`), resetting at `America/Los_Angeles` midnight (with DST handling). Defaults to `AI_DAILY_REQUEST_LIMIT=450` (`300` commentary max + `150` reserved for interactive chat moderation/Ask, leaving a 50-request safety margin below Google's 500 RPD free-tier cap) with strict priority (`moderation > ask > commentary`). Persists `provider_exhausted` and `retry_until` on daily `429` responses instead of retrying repeatedly. *(Note: application-side PostgreSQL counters cannot track external callers sharing the same Gemini project or key.)*
- **Reusable Commentary Cache & Viewer-Aware Policy (`commentaryCache.js`):** Builds a cache key from normalized delivery facts (`batter`, `bowler`, `runs`, `is_wicket`, `extra_type`, `extra_runs`, `model`, `prompt_version`), checks PostgreSQL (`ai_commentary_cache`, up to 3 variations/key, bounded LRU at `AI_COMMENTARY_CACHE_MAX_ENTRIES=2000`) **before** calling Gemini, and filters out stateful overs/scores so lines never leak stale state. When 0 WebSocket viewers and no recent match-page REST activity are present, `always-live` simulation still saves every ball on the 3s loop using cached AI commentary (`[cached-ai]`) or deterministic fallback (`[fallback]`) without wasting background Gemini quota. Cached commentary reuses validated prior Gemini text rather than freshly generating a new LLM line on every ball, and free-tier optimization does **not** guarantee fresh LLM commentary for every delivery once daily quota is exhausted.
- **Batched Async Commentary & Priority:** Collects up to `AI_COMMENTARY_BATCH_SIZE` (`3` default) uncached balls when viewers are active or flushes after `AI_COMMENTARY_BATCH_WAIT_MS` (`6500` ms default), sending one JSON array request. Rejects missing, duplicate, or unknown `seq` items or lines >160 chars, falling back deterministically per invalid/missing ball while persisting valid ones and emitting `{ type: "commentary" }`. Shared priority in `ai.js` pauses background commentary whenever chat moderation or Ask the Match is in flight or during `429` cooldowns (`Retry-After` clamped 15s..120s).
- **2-Layer Chat Moderation:** Rate limit (`5` attempts / `10s` -> `429`) runs first before any AI quota check; Layer 1 checks whole-word keywords (`422`); Layer 2 calls the LLM using reserved interactive quota with `<untrusted_message>` delimiters (`422` if disallowed, fail-closed `503` retryable error if AI is unavailable or daily quota is exhausted).
- **Grounded Ask the Match (`POST /api/matches/:id/ask`):**
  1. **Match Facts Retrieval:** `matchFacts.js` runs one read-only PostgreSQL transaction to build a single-cycle snapshot (score, top scorer, batter/bowler stats, boundaries, extras, last completed over, target/required runs) using JavaScript + `computeScorecard`.
  2. **Intent & Fact Selection:** Gemini classifies `<untrusted_question>` into an allowed `intent` and canonical `factIds` (`jsonMode: true`) — never generating scores or player numbers.
  3. **Hallucination Prevention:** Prompt-injection/secret probes are rejected before any AI call; returned `intent` and `factIds` are validated against the snapshot; unknown players and model-supplied numbers are rejected; unsupported queries return `"I don't have enough match data to answer that question."`.
  4. **Quota & Deterministic Fallback:** Per-client rate limiting (`10` req / `60s` -> `429`) runs before Gemini calls; if Gemini times out (`5000ms`), is rate-limited, or hits daily quota, supported match questions fall back to deterministic DB-backed classification while out-of-scope questions stay refused.

## Progressive Web App & Offline Scorecard (Phase 6A Bonus)

- **Installable PWA:** Ships `frontend/public/manifest.webmanifest` (`Krikbuzz Live`, `standalone`, `#0f766e` theme, `#f3f5f8` background, `192x192`, `512x512`, and `512x512` maskable cricket icons) and captures `beforeinstallprompt` (`useInstallPrompt.js`) to show an **Install App** button when supported (plus an iOS Add to Home Screen tip).
- **Production Service Worker (`sw.js`):** Generated during `npm run build` (`vite.config.js` `krikbuzzPwaPlugin`) with a build-hashed cache (`krikbuzz-shell-<hash>`). Registered in production builds only so dev Vite assets are never cached. Pre-caches the app shell (`index.html`, built JS/CSS bundles, manifest, icons), cleans obsolete caches on `activate` with `skipWaiting()` + `clients.claim()`, uses network-first with `/index.html` fallback for navigations, and ignores non-GET requests, requests with `Authorization` headers, `/api/*`, and `/ws`.
- **Offline Scorecard Storage (`offlineScorecard.js`):** Stores the latest public match snapshot (`matchId`, `teamA`, `teamB`, `cycle`, `activeInnings`, `runs`, `wickets`, `overs`, `runRate`, `topScorer`, `latestSeq`, `updatedAt`, and up to 30 public balls) in `localStorage`. Corrupted data is discarded safely, and monotonic `(cycle, seq)` checks prevent older snapshots from overwriting newer state. Private chat history, predictions, passwords, and API keys are never persisted offline.
- **Offline Mode & Automatic Recovery:** When offline or disconnected, `Scoreboard` shows `"OFFLINE"` / `"RECONNECTING"`, `"Last updated"`, and `"Showing the last saved scorecard. Live updates will resume when you reconnect."` (available even without logging in on `AuthScreen`). Predictions, Fan Chat, and Ask the Match inputs are disabled offline. When connectivity returns, `useMatchFeed.js` reconnects WS with `since=<lastSeq>`, syncs REST state, and restores `Live` only after both WebSocket and sync succeed.
- **Testing Offline Mode in Chrome:** Visit the production app (`npm run preview` or the Vercel URL) online once, open Chrome DevTools -> **Network** -> check **Offline** (or **Application -> Service Workers -> Offline**), then refresh the page. The saved public scorecard loads without a network error. Uncheck **Offline** to watch automatic replay and `Live` restoration.

## Deployment & Security Configuration

### Deployment Checklist (Render & Vercel)
- **Render (`backend/`):** Set `DATABASE_URL`, `JWT_SECRET`, `SIMULATOR_ENABLED=true`, `SIMULATOR_MODE=always-live`, `AI_ENABLED=true`, `AI_PROVIDER=gemini`, `AI_API_KEY`, `AI_MODEL=gemini-3.5-flash-lite`, `AI_TIMEOUT_MS=5000`, `AI_COMMENTARY_BATCH_SIZE=3`, `AI_COMMENTARY_BATCH_WAIT_MS=6500`, `AI_DAILY_REQUEST_LIMIT=450`, `AI_COMMENTARY_DAILY_LIMIT=300`, `AI_INTERACTIVE_RESERVED_REQUESTS=150`, `AI_COMMENTARY_CACHE_MAX_ENTRIES=2000`.
- **Database Migration on Production:** Run idempotent schema migrations (`ai_daily_quota`, `ai_commentary_cache`) safely against Neon/production from `backend/` using a temporary secure prompt (`npm run migrate`) before relying on persistent quota/cache tables.
- **Vercel (`frontend/`):** Set `VITE_API_URL=https://krikbuzzlive-n72c.onrender.com`.

### Rotating the Production Admin Password & Invalidating Old JWTs
If the default local admin (`admin@krikbuzz.test`) was seeded into a production database, rotate its password interactively using `backend/scripts/rotate-admin-password.js` (requires production `DATABASE_URL` in your shell, interactive TTY hidden input, confirmation, and a strong >=16-character password):
```powershell
cd backend
$env:DATABASE_URL = Read-Host -Prompt "Paste production DATABASE_URL" -AsSecureString | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
node scripts/rotate-admin-password.js
Remove-Item Env:DATABASE_URL
```
- `rotate-admin-password.js` updates **only** the targeted `role = 'admin'` row inside a transaction (`ROLLBACK` unless `rows.length === 1`) and never touches fan accounts, deliveries, predictions, or chat.
- **Invalidating old admin JWTs:** `backend/src/middleware/auth.js` verifies every token against `process.env.JWT_SECRET`. Rotating `JWT_SECRET` in Render's **Environment** settings (and clicking **Save, rebuild, and deploy**) immediately invalidates every previously issued admin (and fan) JWT with HTTP `401` so new tokens must be obtained using the rotated password.

- **Verified Production Capacity & Audit Report:** Full Phase 6E audit (M1–M7 + PWA matrix, API contract results, Neon/Render storage & compute math) is documented in [docs/FINAL_VERIFICATION.md](docs/FINAL_VERIFICATION.md).

## Known Hosting & AI Limitations

- **Continuous Uptime vs Free Tiers (to Jan 31, 2027):** Render's Free Web Service (`750` instance hours/month, `512 MB` RAM, `5 GB/mo` outbound bandwidth) spins down after `15` minutes of idle inactivity (`~60s` cold start). Meanwhile, Neon's Free Tier provides `1 GB` project storage and `5 GB/mo` egress, but only **`100` CU-hours/month** (`0.25 CU * 744 h ≈ 186 CU-hours/month` if `3s` `always-live` inserts prevent scale-to-zero). Sustaining uninterrupted 24/7 writes until Jan 31, 2027 requires an always-on host (e.g., Render Starter `$7/mo`) plus Neon Launch (`~$19.72/mo` compute + `~$0.11/mo` storage) or `SIMULATOR_MODE=viewer-driven`.
- **PostgreSQL Storage Growth:** Measured locally on `10,000` schema-identical rows at `277.71 bytes/ball` (heap + indexes). `38` continuous days (`28,800` balls/day = `1,094,400` balls) adds `~303.9 MB` (`~289.8 MiB`) to `balls`, fitting under Neon's `1 GB` storage cap.
- **Gemini 500 RPD Free Tier Quota:** `aiQuota.js`, `ai_commentary_cache`, and viewer-aware commentary gating avoid wasting quota when idle, but cannot generate fresh Gemini lines for every delivery once Google's `500` RPD limit is exhausted (`POST /chat` fails closed with `503` while commentary and Ask fall back deterministically).

## AI Usage Log

- Used an AI coding assistant (Antigravity / Gemini) to implement the Express + PostgreSQL + WebSocket backend, React + Vite frontend, unit/integration tests, Phase 5A/5B AI features, Phase 6A PWA offline shell & scorecard, Phase 6B reliability/security fixes, Phase 6C 50-client production load test script and verification report, and Phase 6D responsive dark-navy UI/UX redesign.
- Verified Phase 6C against `https://krikbuzzlive-n72c.onrender.com` with 60s (`20` balls, `947/947`) and 5-minute (`100` balls, `4,946/4,946`) 50-client WS load tests, multi-client reconnects, and full production REST API contract checks (`docs/LOAD_TEST_REPORT.md`).
- Verified Phase 6D UI/UX and offline PWA behavior locally against isolated test PostgreSQL + production `vite preview` (`dist/sw.js`): auth signup/login & password toggle, live scoreboard & recent delivery strip, post-over prediction scoring & leaderboard WebSocket updates, chat moderation (`200` + `422`), grounded Ask the Match answers, offline Service Worker reload & automatic reconnect, and responsive viewports (`360px`–`1440px`) with `0` console errors.
- Verified production admin password rotation (`401` on old local password), `429` Gemini Free Tier daily quota exhaustion behavior (`limit: 500` RPD on `gemini-3.5-flash-lite`), fail-closed `503` chat moderation, and deterministic fallback continuity for commentary and Ask the Match.

## Local / Isolated Test Logins

| Role  | Email                  | Password    | Scope                        |
|-------|------------------------|-------------|------------------------------|
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   | Public demo & evaluation     |
| Admin | `admin@krikbuzz.test`  | `Admin@123` | **Local / isolated tests only** (set `SEED_ADMIN_PASSWORD` in production) |

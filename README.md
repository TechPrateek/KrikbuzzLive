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
- **AI Integration:** Dual-provider router combining Google Gemini (`gemini-3.5-flash-lite`) and Cloudflare Workers AI (`@cf/meta/llama-3.1-8b-instruct-fast` / `@cf/ibm-granite/granite-4.0-h-micro` for commentary, `@cf/meta/llama-3.1-8b-instruct-fast` for moderation, `@cf/openai/gpt-oss-20b` for Ask the Match) via native `fetch` + `AbortController`, with independent PostgreSQL request/neuron quota tracking, reusable commentary caching, and deterministic local fallbacks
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
  - `AI_PROVIDER` — `gemini` (default), `cloudflare`, `auto`, or `groq`
  - `AI_FALLBACK_ENABLED` — `true` (default) to automatically fail over across configured providers
  - `AI_API_KEY` — server-side API key for Gemini/Groq (never expose in frontend)
  - `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` — Cloudflare Workers AI credentials (server-side only)
  - `CLOUDFLARE_COMMENTARY_MODEL` / `CLOUDFLARE_MODERATION_MODEL` / `CLOUDFLARE_ASK_MODEL` — task-specific Cloudflare models (benchmark defaults: `@cf/meta/llama-3.1-8b-instruct-fast` for commentary & moderation, `@cf/openai/gpt-oss-20b` for Ask)
  - `AI_COMMENTARY_PROVIDERS` / `AI_MODERATION_PROVIDERS` / `AI_ASK_PROVIDERS` — optional task-specific provider order lists (e.g. `cloudflare,gemini`)
  - `CLOUDFLARE_DAILY_NEURON_LIMIT` / `CLOUDFLARE_COMMENTARY_NEURON_LIMIT` / `CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS` — independent Cloudflare neuron budget (`9000` / `5500` / `3500` defaults under `10,000`/day free cap, UTC reset)
  - `AI_MODEL` — model name (defaults to `gemini-3.5-flash-lite` for Gemini or `llama-3.1-8b-instant` for Groq)
  - `AI_TIMEOUT_MS` — per-request timeout in ms (defaults to `5000`)
  - `AI_COMMENTARY_BATCH_SIZE` — consecutive balls combined per AI commentary call (`3` by default; `1..5`)
  - `AI_COMMENTARY_BATCH_WAIT_MS` — max wait before flushing a partial commentary batch (`6500` ms default)
  - `AI_DAILY_REQUEST_LIMIT` — total application daily AI request budget (`450` default; leaves 50-request safety margin under Gemini's 500 RPD free-tier cap)
  - `AI_COMMENTARY_DAILY_LIMIT` — maximum daily AI calls spent on commentary (`300` default)
  - `AI_INTERACTIVE_RESERVED_REQUESTS` — daily quota reserved for chat moderation + Ask the Match (`150` default; prioritizes moderation > Ask > commentary)
  - `AI_COMMENTARY_CACHE_MAX_ENTRIES` — maximum cached reusable AI commentary lines in PostgreSQL (`2000` default)
  - `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` — optional admin credentials for `npm run seed` (required in `NODE_ENV=production` to seed an admin account; falls back to local test credentials only outside production)
  - `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` — optional standard Web Push VAPID keys for wicket push notifications (generate once locally with `npx web-push generate-vapid-keys`; `VAPID_SUBJECT` uses `mailto:` or `https://`; never expose `VAPID_PRIVATE_KEY`)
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
- `GET /api/matches/:id/innings-summaries?cycle=<int>&limit=<1..20>` — fetch persisted completed-innings summaries (`latest` + `summaries` ordered `cycle DESC, innings DESC`, `404` for unknown match)
- `GET /api/matches/:id/push/vapid-public-key` — auth required; returns `{ enabled, publicKey }` (never returns private key)
- `GET /api/matches/:id/push/status` — auth required; returns `{ subscribed, count, configured }` for the current user
- `POST /api/matches/:id/push/subscribe` — auth required; validates HTTPS Web Push service endpoint (SSRF allowlist) and stores subscription for the authenticated user
- `DELETE /api/matches/:id/push/subscribe` — auth required; deletes only the authenticated user's subscription(s) for `:id`

## Realtime (WebSocket)

- **URL:** `ws://localhost:4000/ws?matchId=<id>&since=<seq>` (`matchId` required; `since` defaults to `0`).
- **Messages:**
  - On connect: `{ "type": "hello", "matchId": "...", "lastSeq": <latest seq in DB> }`
  - On each ball: `{ "type": "ball", "seq": <integer>, ...all ball fields }`
  - On async commentary completion: `{ "type": "commentary", "matchId": "...", "seq": <integer>, "commentary": "..." }`
  - On leaderboard score change: `{ "type": "leaderboard", "matchId": "...", "leaderboard": [ ... ] }`
  - On accepted fan chat message: `{ "type": "chat", "id": ..., "match_id": "...", "user_id": ..., "user_name": "...", "text": "...", "created_at": "..." }`
  - On completed innings summary persistence: `{ "type": "innings_summary", "matchId": "...", "cycle": <int>, "innings": <1|2>, "summary": { ... } }` (never advances `lastSeq`)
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

- **Multi-Provider Router & Automatic Failover (`ai.js`, `providers/cloudflare.js`):** Supports both **Google Gemini** (`gemini-3.5-flash-lite`) and **Cloudflare Workers AI** (`@cf/meta/llama-3.1-8b-instruct-fast`, `@cf/ibm-granite/granite-4.0-h-micro`, `@cf/openai/gpt-oss-20b`). When `AI_FALLBACK_ENABLED=true`, exhausted quota (`provider_exhausted`), `429`, `401`/`403`, timeouts, or malformed outputs trigger bounded failover (max `1` attempt per provider). Valid moderation rejections (`allowed: false`) and valid `unsupported` Ask classifications never trigger failover to another provider.
- **Model Selection Benchmark (Section 2/7):** Testing Cloudflare models directly revealed that `@cf/meta/llama-guard-3-8b` (~9.1 neurons/call) misclassified disguised cricket insults (`"You are complete tr4sh."`, `"You are an id10t."`) as `safe`, while `@cf/ibm-granite/granite-4.0-h-micro` false-positived team criticism (`"What a terrible performance..."`), failed an anti-injection check, and occasionally invented wicket/wide details. `@cf/meta/llama-3.1-8b-instruct-fast` (`~1.1` neurons/msg moderation, `~3.1` neurons/3-ball batch, `340–965 ms`) achieved 8/8 moderation accuracy and factual commentary, while `@cf/openai/gpt-oss-20b` (`reasoning: { effort: 'low' }`, `~3.3–3.8` neurons, `600–820 ms`) reliably classified Ask intents. Cloudflare defaults to routing both `@cf/meta/llama-guard-3-8b` (moderation) and `@cf/ibm-granite/granite-4.0-h-micro` (commentary, which invented `"is out"` on dot balls and `"caught by"` in tests) to **`@cf/meta/llama-3.1-8b-instruct-fast`** (`~963 ms`, `~3.09` neurons/3-ball batch) unless overridden via `CLOUDFLARE_ALLOW_LLAMA_GUARD=true` / `CLOUDFLARE_ALLOW_GRANITE=true`; `isReusableCommentarySafe` also rejects non-wicket dismissal claims and invalid extra/wide phrasing.
- **Independent Provider Quotas (`aiQuota.js`):** Tracks Gemini and Cloudflare separately in `ai_daily_quota` (`PRIMARY KEY (provider, quota_date)`): Gemini enforces `450` requests/day (`300` commentary + `150` interactive, Pacific midnight DST reset), while Cloudflare enforces conservative **neuron** accounting (`9,000` neurons/day = `5,500` commentary + `3,500` reserved interactive + `500` moderation floor, UTC `00:00` reset) and reconciles reservations against exact `usage.neurons` returned by Cloudflare. Exhausting one provider does not block the other.
- **Reusable Commentary Cache & Viewer-Aware Policy (`commentaryCache.js`):** Includes `provider`, `model`, and `prompt_version` (`v2-reusable`) in the cache key, enforces stateful & dismissal/wide hallucination guards (`isReusableCommentarySafe`), reuses up to 3 variations/key (`2000` LRU cap), skips background LLM calls when `0` viewers are active, and logs `Commentary [ai:cloudflare]`, `Commentary [ai:gemini]`, `Commentary [cached-ai]`, or `Commentary [fallback]`.
- **Batched Async Commentary & Priority:** Collects up to `AI_COMMENTARY_BATCH_SIZE` (`3` default) uncached balls when viewers are active or flushes after `AI_COMMENTARY_BATCH_WAIT_MS` (`6500` ms default), rejecting missing, duplicate, unknown, or hallucinated `seq` entries with deterministic per-ball fallback while preserving non-blocking 3s delivery.
- **2-Layer Chat Moderation:** Rate limit (`5` attempts / `10s` -> `429`) runs first; Layer 1 checks whole-word keywords (`422`); Layer 2 calls the active moderation provider using reserved interactive budget (`422` if disallowed, fail-closed `503` only when all moderation providers fail or exhaust quota).
- **Grounded Ask the Match (`POST /api/matches/:id/ask`):**
  1. **Match Facts Retrieval:** `matchFacts.js` runs one read-only PostgreSQL transaction to build a single-cycle snapshot (score, top scorer, batter/bowler stats, boundaries, extras, last completed over, target/required runs) using JavaScript + `computeScorecard`.
  2. **Intent & Fact Selection:** Gemini classifies `<untrusted_question>` into an allowed `intent` and canonical `factIds` (`jsonMode: true`) — never generating scores or player numbers.
  3. **Hallucination Prevention:** Prompt-injection/secret probes are rejected before any AI call; returned `intent` and `factIds` are validated against the snapshot; unknown players and model-supplied numbers are rejected; unsupported queries return `"I don't have enough match data to answer that question."`.
  4. **Quota & Deterministic Fallback:** Per-client rate limiting (`10` req / `60s` -> `429`) runs before Gemini calls; if Gemini times out (`5000ms`), is rate-limited, or hits daily quota, supported match questions fall back to deterministic DB-backed classification while out-of-scope questions stay refused.
- **Voice Ask the Match (Phase 6H Bonus — `speech.js`, `useSpeechRecognition.js`, `AskMatch.jsx`):**
  1. **Browser Speech Recognition:** Uses `window.SpeechRecognition` / `window.webkitSpeechRecognition` (`en-IN`, single utterance, interim status updates) strictly when the user taps the microphone button. Populates the existing 300-character input without auto-submitting so transcripts can be edited and verified first.
  2. **Spoken Grounded Answers (`SpeechSynthesis`):** Assistant bubbles offer an explicit **Listen** / **Stop** button speaking the exact PostgreSQL-grounded API answer text (no extra LLM call, no overlapping playback, stops on clear/unmount).
  3. **Privacy & Compatibility:** No raw audio is recorded or uploaded to Krikbuzz Live (the browser may route speech recognition through its own remote service). Automatically cancels listening when offline, disables unsupported mic controls gracefully while keeping typed Ask active, and preserves all server-side Ask guardrails, rate limits, failover, and quotas.
- **Grounded AI Innings Summary — G2 (`inningsSummary.js`, `GET /api/matches/:id/innings-summaries`):**
  1. **Automatic Detection & Snapshot:** Detects 20 overs (`120` legal balls), all-out (`10` wickets), and successful 2nd-innings chase (`runs >= target`) asynchronously after DB commit via `setImmediate`. Reads one `REPEATABLE READ READ ONLY` single-cycle snapshot without mixing cycles.
  2. **Verified Highlight Selection:** AI (`@cf/meta/llama-3.1-8b-instruct-fast` on Cloudflare at `~891 ms` / `2.93` neurons; automatic failover to Gemini) chooses **exactly 3 distinct highlights** from canonical DB fact IDs (`top_scorer`, `leading_wicket_taker`, `highest_scoring_over`, `boundaries`, `innings_total`, `run_rate`, `extras`, `target_set`, `match_result`). The backend rejects invalid/unsupported fact IDs and constructs every sentence strictly from DB stats.
  3. **Persistence, Recovery & Transparency:** Stored once per `(match_id, cycle, innings)` in `innings_summaries` (`ON CONFLICT DO NOTHING`), broadcast via WS `innings_summary` without advancing `lastSeq`, bounded restart recovery (`maxRecover: 2`), shares background commentary quota without touching the moderation floor, and clearly badges `AI-assisted (<provider>)` vs `Database fallback` in `InningsSummary.jsx`.

## Progressive Web App & Offline Scorecard (Phase 6A Bonus)

- **Installable PWA:** Ships `frontend/public/manifest.webmanifest` (`Krikbuzz Live`, `standalone`, `#0f766e` theme, `#f3f5f8` background, `192x192`, `512x512`, and `512x512` maskable cricket icons) and captures `beforeinstallprompt` (`useInstallPrompt.js`) to show an **Install App** button when supported (plus an iOS Add to Home Screen tip).
- **Production Service Worker (`sw.js`):** Generated during `npm run build` (`vite.config.js` `krikbuzzPwaPlugin`) with a build-hashed cache (`krikbuzz-shell-<hash>`). Registered in production builds only so dev Vite assets are never cached. Pre-caches the app shell (`index.html`, built JS/CSS bundles, manifest, icons), cleans obsolete caches on `activate` with `skipWaiting()` + `clients.claim()`, uses network-first with `/index.html` fallback for navigations, and ignores non-GET requests, requests with `Authorization` headers, `/api/*`, and `/ws`.
- **Offline Scorecard Storage (`offlineScorecard.js`):** Stores the latest public match snapshot (`matchId`, `teamA`, `teamB`, `cycle`, `activeInnings`, `runs`, `wickets`, `overs`, `runRate`, `topScorer`, `latestSeq`, `updatedAt`, and up to 30 public balls) in `localStorage`. Corrupted data is discarded safely, and monotonic `(cycle, seq)` checks prevent older snapshots from overwriting newer state. Private chat history, predictions, passwords, and API keys are never persisted offline.
- **Offline Mode & Automatic Recovery:** When offline or disconnected, `Scoreboard` shows `"OFFLINE"` / `"RECONNECTING"`, `"Last updated"`, and `"Showing the last saved scorecard. Live updates will resume when you reconnect."` (available even without logging in on `AuthScreen`). Predictions, Fan Chat, and Ask the Match inputs are disabled offline. When connectivity returns, `useMatchFeed.js` reconnects WS with `since=<lastSeq>`, syncs REST state, and restores `Live` only after both WebSocket and sync succeed.
- **Testing Offline Mode in Chrome:** Visit the production app (`npm run preview` or the Vercel URL) online once, open Chrome DevTools -> **Network** -> check **Offline** (or **Application -> Service Workers -> Offline**), then refresh the page. The saved public scorecard loads without a network error. Uncheck **Offline** to watch automatic replay and `Live` restoration.
- **Wicket Push Notifications (Phase 6J Bonus — Standard Web Push / VAPID):**
  - Generate VAPID keys once locally (never regenerate on restart, never commit `VAPID_PRIVATE_KEY`):
    ```bash
    cd backend
    npx web-push generate-vapid-keys
    ```
  - Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (`mailto:you@example.com` or `https://...`) in Render / `backend/.env` and run `npm run migrate` on production Neon to create `push_subscriptions`.
  - Users explicitly tap **Enable wicket alerts** on `MatchScreen` (permission is never requested automatically on page load). On every wicket delivery, `pushNotifications.js` sends a grounded payload (`batter`, `bowlingTeam`, `bowler`, `score`, `overs`, `seq`) asynchronously with zero AI calls, bounded concurrency (`5`), `5s` timeout, SSRF endpoint allowlist, deduplication, and automatic cleanup on HTTP `404`/`410`.
  - `dist/sw.js` handles `push` and `notificationclick` without affecting offline caching or caching authenticated APIs. Note: **iPhone/iPad Safari** requires adding the app to the Home Screen first before Web Push works.

## Deployment & Security Configuration

### Deployment Checklist (Render & Vercel)
- **Render (`backend/`):** Set `DATABASE_URL`, `JWT_SECRET`, `SIMULATOR_ENABLED=true`, `SIMULATOR_MODE=always-live`, `AI_ENABLED=true`, `AI_PROVIDER=gemini` (or `auto`), `AI_FALLBACK_ENABLED=true`, `AI_API_KEY`, `AI_MODEL=gemini-3.5-flash-lite`, `AI_TIMEOUT_MS=5000`, `AI_COMMENTARY_BATCH_SIZE=3`, `AI_COMMENTARY_BATCH_WAIT_MS=6500`, `AI_DAILY_REQUEST_LIMIT=450`, `AI_COMMENTARY_DAILY_LIMIT=300`, `AI_INTERACTIVE_RESERVED_REQUESTS=150`, `AI_COMMENTARY_CACHE_MAX_ENTRIES=2000`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_COMMENTARY_MODEL=@cf/meta/llama-3.1-8b-instruct-fast`, `CLOUDFLARE_MODERATION_MODEL=@cf/meta/llama-3.1-8b-instruct-fast`, `CLOUDFLARE_ASK_MODEL=@cf/openai/gpt-oss-20b`, `CLOUDFLARE_DAILY_NEURON_LIMIT=9000`, `CLOUDFLARE_COMMENTARY_NEURON_LIMIT=5500`, `CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS=3500`.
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
- **Gemini & Cloudflare Free-Tier Quotas:** `aiQuota.js` keeps Gemini (`500` RPD limit) and Cloudflare (`10,000` neurons/day, resetting `00:00 UTC`) isolated so exhausting one never blocks the other. Note that high commentary traffic without viewer gating or cache hits would still exhaust `9,000` neurons/day depending on model neuron cost (`~0.9–3.1` neurons per 3-ball batch), and `ai_daily_quota` cannot track external callers sharing the same API keys.

## AI Usage Log

- Used an AI coding assistant (Antigravity / Gemini) to implement the Express + PostgreSQL + WebSocket backend, React + Vite frontend, unit/integration tests, Phase 5A/5B AI features, Phase 6A PWA offline shell & scorecard, Phase 6B reliability/security fixes, Phase 6C 50-client production load test script and verification report, Phase 6D responsive dark-navy UI/UX redesign, Phase 6F Cloudflare Workers AI + Gemini multi-provider failover, and Phase 6G (G2) grounded AI innings summaries with 3 highlights.
- Verified Phase 6G locally with isolated PostgreSQL (`9/9` innings-summary tests, `76/76` backend total), real Cloudflare Workers AI smoke tests (`@cf/meta/llama-3.1-8b-instruct-fast`: `891 ms`, `2.93` neurons; `@cf/openai/gpt-oss-20b`: `893 ms`, `7.64` neurons), and Chrome desktop/mobile (`1440px` / `390px`) visual verification. Also verified **live on production** (`GET /api/matches/demo/innings-summaries` returned Cycle `39` Inn `2`, `Australia 156/2` chasing `156`, `source: "ai"`, `provider: "cloudflare"`, `model: "@cf/meta/llama-3.1-8b-instruct-fast"`).
- Implemented Phase 6H (simulator chase-completion fix `e38ad07` + Voice Ask the Match using Web Speech API & `SpeechSynthesis`). Verified `78/78` backend tests (`15` suites), `9/9` frontend tests (`3` suites, including mocked speech lifecycle tests), and headless Chrome UI checks (`1440px`/`390px`/`360px`, `0` overflow, `0` console errors). Real physical microphone capture requires manual interactive Chrome testing on HTTPS.
- Fixed cricket data integrity in `simulator.js` (`9ff0c4c`, `aaf483e`): added full 11-batter/5-bowler team rosters, innings 1/2 team swap, real strike/wicket/over-end rotation, and restart replay; verified live on Render (`Cycle 41` Inn 2: `Australia 136/10` vs `India`, `Pat Cummins` top scorer, `Jasprit Bumrah` biggest over).
- Implemented Phase 6J (standard Web Push + VAPID wicket alerts via `web-push`, `push_subscriptions` migration, SSRF endpoint allowlist, `sw.js` `push` + `notificationclick` handlers, and `WicketAlerts.jsx`). Verified `85/85` backend tests and `13/13` frontend tests locally; real background push delivery requires setting production VAPID keys and running the Neon migration.
- Verified Phase 6C against `https://krikbuzzlive-n72c.onrender.com` with 60s (`20` balls, `947/947`) and 5-minute (`100` balls, `4,946/4,946`) 50-client WS load tests, multi-client reconnects, and full production REST API contract checks (`docs/LOAD_TEST_REPORT.md`).
- Verified Phase 6D UI/UX and offline PWA behavior both locally and on `https://frontend-sandy-zeta-affiiuywfj.vercel.app/` (`sw.js`, authenticated & unauthenticated offline scorecard reload, `1440px`/`390px` zero overflow, `0` console errors).
- Verified Phase 6F Cloudflare Workers AI models directly against live APIs: benchmarked `@cf/meta/llama-3.1-8b-instruct-fast` (8/8 moderation accuracy at `341–905 ms`, `~1.1` neurons/msg; factual 3-ball commentary at `963 ms`, `3.09` neurons), `@cf/ibm-granite/granite-4.0-h-micro` (`0.5–0.9` neurons), `@cf/meta/llama-guard-3-8b` (`~9.1` neurons; missed `tr4sh`/`id10t`), and `@cf/openai/gpt-oss-20b` (`601–820 ms`, `~3.3–3.8` neurons Ask classification).

## Local / Isolated Test Logins

| Role  | Email                  | Password    | Scope                        |
|-------|------------------------|-------------|------------------------------|
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   | Public demo & evaluation     |
| Admin | `admin@krikbuzz.test`  | `Admin@123` | **Local / isolated tests only** (set `SEED_ADMIN_PASSWORD` in production) |

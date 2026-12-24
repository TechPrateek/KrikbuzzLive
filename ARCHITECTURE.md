# Krikbuzz Live — Architecture

This document describes the implemented system based strictly on the current codebase.

## 0. System Architecture Diagram

```mermaid
flowchart LR
  User["Browser / PWA (React + Vite on Vercel)"] -->|HTTPS REST| API["Express API (Render Node.js)"]
  User <-->|"WSS /ws?matchId=demo&since=seq"| Hub["WebSocket Hub (ws)"]
  Sim["Ball Simulator (always-live 3s)"] -->|"INSERT + FOR UPDATE"| DB[("PostgreSQL (Neon)")]
  Sim -->|ballEvents| Hub
  Sim -->|ballEvents| Pred["Prediction Scorer"]
  Sim -->|ballEvents| Comm["Commentary Worker (Batch=3)"]
  Pred -->|"leaderboard event"| Hub
  Comm -->|"Check/Save Cache & Quota"| DB
  Comm -->|Failover REST + Timeout| AI["Multi-Provider AI Router (Gemini + Cloudflare Workers AI)"]
  Comm -->|"commentary event"| Hub
  API -->|Chat Moderation & Ask AI| AI
  API -->|SQL Read/Write| DB
```

## 1. Components

### Backend (`backend/`)
- **Entrypoint (`src/index.js`):** Loads environment variables (`dotenv`), creates an HTTP server wrapping the Express `app`, attaches the WebSocket hub (`attachWebSocketHub(server)`), starts the `demo` simulator immediately when `SIMULATOR_MODE=always-live` (default), and runs startup prediction recovery (`scorePendingOvers`).
- **Express App (`src/app.js`):** Configures `cors()`, `express.json()`, mounts `/api/health`, `/api/auth`, `/api/matches`, phase-1 auth verification routes (`/api/me`, `/api/admin-check`), and a JSON fallback error handler.
- **Database Pool (`src/db.js`):** Creates a single `pg.Pool` from `DATABASE_URL` with `ssl: { rejectUnauthorized: false }` for managed PostgreSQL (Neon).
- **Auth & Roles (`src/routes/auth.js`, `src/middleware/auth.js`, `scripts/seed.js`, `scripts/rotate-admin-password.js`):** Handles signup/login with `bcryptjs` and `jsonwebtoken`, `requireAuth` and `requireRole(role)` middleware, environment-configured admin seeding in production (`SEED_ADMIN_PASSWORD`), and interactive hidden-prompt production admin password rotation (`rotate-admin-password.js`). Rotating `JWT_SECRET` invalidates all previously issued JWTs immediately.
- **Matches & Scorecard (`src/routes/matches.js`, `src/services/scorecard.js`):** Serves match list, unlimited batched `GET /balls?since=<seq>` (plus `?last=N` and optional `?limit`), `REPEATABLE READ READ ONLY` current-cycle scorecard (`{ match, cycle, latestSeq, innings }`), predictions, leaderboard, fan chat, Ask the Match (`POST /api/matches/:id/ask`), and admin-triggered ball simulation (`POST /api/matches/:id/simulate`).
- **Match Facts & Ask the Match (`src/services/matchFacts.js`, `src/services/askMatch.js`):** Builds a consistent `REPEATABLE READ READ ONLY` single-cycle PostgreSQL snapshot (`getMatchFacts`) and answers natural-language questions via Gemini intent/fact-ID classification, backend hallucination guardrails, and deterministic fallback.
- **Completed Innings Summary (`src/services/inningsSummary.js`):** Detects innings completion (20 overs, all-out, or successful 2nd-innings chase) asynchronously via `setImmediate` after DB commit, computes verified single-cycle stats (`REPEATABLE READ READ ONLY`), uses the multi-provider AI router (sharing background commentary quota) to select **exactly 3 distinct grounded highlights** from canonical fact IDs, persists once per `(match_id, cycle, innings)` in `innings_summaries` (`ON CONFLICT DO NOTHING`), caps startup recovery (`maxRecover: 2`), and emits `innings_summary` on `ballEvents`.
- **Wicket Push Notifications (`src/services/pushNotifications.js`):** Standard Web Push (`web-push` + VAPID, zero Firebase/AI calls). Validates HTTPS push service endpoints against an SSRF allowlist, enforces JWT auth and per-user ownership on `push_subscriptions`, sends wicket notifications asynchronously via `setImmediate` with bounded concurrency (`5`) and `5s` timeout, deduplicates per `(matchId, seq, subscriptionId)`, and deletes expired subscriptions on HTTP `404`/`410`.
- **Predictions & Leaderboard (`src/services/predictions.js`):** Handles over-prediction locking in PostgreSQL transactions, automatic over scoring (`scorePendingOvers`) via `setImmediate` after `'ball'` events and on startup, and leaderboard ranking without exposing emails or password hashes.
- **Fan Chat & Moderation (`src/services/chat.js`, `src/services/moderation.js`):** Enforces 300-character limits, a rolling 5-attempts-per-10s rate limit (`429`) before AI calls, 2-layer moderation (Layer 1 local keywords, Layer 2 LLM JSON classification with `<untrusted_message>` prompt-injection delimiters, returning `422` or fail-closed `503`), persistence in `chat_messages`, and WebSocket `'chat'` broadcasts.
- **AI Provider Router, Cloudflare Adapter, Quota Manager & Cached Commentary (`src/services/ai.js`, `src/services/providers/cloudflare.js`, `src/services/aiQuota.js`, `src/services/commentaryCache.js`, `src/services/commentary.js`):** Multi-provider router with automatic bounded failover across **Google Gemini** (`gemini-3.5-flash-lite`) and **Cloudflare Workers AI** (`@cf/meta/llama-3.1-8b-instruct-fast`, `@cf/ibm-granite/granite-4.0-h-micro`, `@cf/openai/gpt-oss-20b`, plus Llama Guard 3 normalization support). `aiQuota.js` tracks per-provider PostgreSQL budgets independently (`PRIMARY KEY (provider, quota_date)`): `450` requests/day for Gemini (`America/Los_Angeles` DST reset) and conservative neuron reservation/reconciliation (`9,000` neurons/day = `5,500` commentary + `3,500` reserved interactive + `500` moderation floor, UTC `00:00` reset) for Cloudflare. `commentary.js` checks `ai_commentary_cache` (provider + model + prompt version, max `2000` LRU entries) across active providers before calling AI, guards against stateful/invented dismissal/wide outputs, skips background LLM calls with `0` viewers, persists valid lines, and logs `Commentary [ai:cloudflare]`, `Commentary [ai:gemini]`, `Commentary [cached-ai]`, or `Commentary [fallback]`.
- **Ball Simulator (`src/services/simulator.js`):** Generates deliveries (`nextBall`), tracks `runs`/`target` so 2nd-innings chases end immediately when `runs >= target` (aligned with `predictions.js` and `inningsSummary.js`), serializes DB inserts per match (`withMatchLock`), prevents overlapping ticks (`runningTicks`), handles DB failures without crashing, emits `'ball'` events on `ballEvents`, and supports `SIMULATOR_MODE=always-live` (default continuous 3s loop with immediate cycle rollover) or `viewer-driven` (optional 180s idle pause).
- **WebSocket Hub (`src/ws/hub.js`):** Runs a `ws` `WebSocketServer` on `/ws`, tracks subscribers in `Map<matchId, Set<client>>`, handles unlimited paginated missed-ball replay (500-row batches + bounded live buffer), fans out live balls via `publishBall`, runs a 30s ping/pong heartbeat (in-memory only, no DB queries), and enforces a 1 MB `bufferedAmount` backpressure limit.
- **Health Check (`src/routes/health.js`):** Returns `{ "status": "ok" }` directly without querying PostgreSQL.

### Frontend (`frontend/`)
- **API Client (`src/api.js`):** Wraps `fetch` calls to `VITE_API_URL` (preserving HTTP `status` on errors), derives `WS_URL` (`http` -> `ws`, `https` -> `wss`), exposes helpers for auth, balls, scorecard, predictions, leaderboard, and chat, and safely stores `{ token, user }` in `localStorage`.
- **Realtime & Offline Hook (`src/useMatchFeed.js`, `src/offlineScorecard.js`):** Loads initial balls (`?last=30`), scorecard, leaderboard, recent chat (`?last=50`), and user predictions, opens a single `/ws?matchId=demo&since=<lastSeq>` connection handling `ball`, `commentary`, `leaderboard`, `chat`, and `hello` events, deduplicates balls (`seq`) and chat (`id`, max 50 in memory), buffers out-of-order `commentary` events without advancing `lastSeq`, debounces `/scorecard` (`300ms`), persists monotonic public scorecard snapshots in `localStorage`, and re-syncs REST state before restoring `Live` status on reconnect.
- **PWA Shell & Install (`vite.config.js`, `src/main.jsx`, `src/useInstallPrompt.js`):** `krikbuzzPwaPlugin` emits a versioned `dist/sw.js` during production builds (`skipWaiting()`, `clients.claim()`, obsolete cache cleanup, network-first navigation with `/index.html` fallback, and strict exclusion of non-GET, `Authorization`, `/api/`, and `/ws` requests); `useInstallPrompt` captures `beforeinstallprompt` for an `Install App` header button and iOS tip.
- **UI Components (`src/App.jsx`, `src/components/*`, `src/styles.css`):**
  - `AuthScreen.jsx`: Login and signup toggle form that disables auth submission while offline and still renders the public saved `Scoreboard` without exposing private features.
  - `MatchScreen.jsx`: Responsive mobile-first dashboard (`Scoreboard` -> `BallFeed` -> `Predictions` -> `Leaderboard` -> `FanChat` -> `AskMatch`) switching to a 2-column grid at `>= 900px`, showing `Install App` when available.
  - `Scoreboard.jsx` & `BallFeed.jsx`: Accessible `aria-live="polite"` scoreboard (displaying `OFFLINE`/`RECONNECTING` banner and `Last updated` timestamp for cached data) and 60-ball newest-first feed with 4/6/W/Wd/Nb badges.
  - `Predictions.jsx`, `Leaderboard.jsx`, `FanChat.jsx`, `AskMatch.jsx`: Real-time fan interactions that cleanly disable mutations with an offline explanation whenever network/backend connectivity is unavailable. `AskMatch.jsx` also integrates `src/speech.js` + `src/useSpeechRecognition.js` for explicit opt-in Web Speech API input (editable before sending, never uploading raw audio) and `SpeechSynthesis` playback of the exact validated API answer.

## 2. Data Flow for a Live Ball

1. A logged-in browser renders `MatchScreen`, which calls `useMatchFeed('demo')`.
2. `useMatchFeed` fetches `GET /api/matches/demo/balls?last=30` and `GET /api/matches/demo/scorecard`, records `lastSeq`, and connects to `ws://<host>/ws?matchId=demo&since=<lastSeq>`.
3. In `simulator.js`, `always-live` runs continuously every `3000ms` from server startup; in optional `viewer-driven` mode, `touchSimulator('demo')` wakes on REST/WS connects and pauses after `180s` with 0 viewers.
4. Every `3000ms` (unless `SIMULATOR_ENABLED=false` or a tick is already in flight), `simulator.js` acquires the per-match promise lock, generates `nextBall(state)`, runs a parameterized `INSERT INTO balls ... RETURNING ...`, updates `matchStates`, and emits `ballEvents.emit('ball', savedBall)`.
5. `ws/hub.js` receives the `'ball'` event and calls `publishBall(ball)`, which runs `JSON.stringify({ type: 'ball', ...ball })` once and sends that string to every `OPEN` client for `'demo'`.
6. Separately via `setImmediate`, `commentary.js` enqueues `{ matchId, seq }` into its batched queue (`BATCH_SIZE=3`, `BATCH_WAIT_MS=6500`), yields cleanly to interactive chat/Ask requests or shared `60s` (`Retry-After`) `429` cooldowns, validates returned JSON arrays by `seq`, saves `balls.commentary`, and emits `'commentary'` for `publishCommentary`.
7. `useMatchFeed` checks `msg.seq > lastSeq` for `'ball'`, updates matching `seq` on `'commentary'` without advancing `lastSeq`, and schedules a `300ms`-debounced `GET /api/matches/demo/scorecard` (`REPEATABLE READ`) whose `(cycle, latestSeq)` is saved atomically in the offline scorecard cache.
8. `/api/health` never wakes the simulator or queries PostgreSQL in any mode.

## 3. Prediction Scoring & Fan Chat Flow

### Prediction Locking & Automatic Scoring
1. `POST /api/matches/:id/predictions` opens a PostgreSQL transaction and locks the match row (`SELECT id FROM matches WHERE id = $1 FOR UPDATE`)—the same lock acquired by `simulator.js` during `INSERT INTO balls`—preventing a race between prediction submission and the first delivery of an over.
2. If the target innings has ended or **any** ball exists in `balls` for `(match_id, cycle, innings, over)` (including an opening wide or no-ball), the request fails with `409`. Duplicate `(user_id, match_id, cycle, innings, over)` inserts hit the unique index and also return `409`.
3. After each committed ball, `predictions.js` schedules `scorePendingOvers(matchId)` via `setImmediate` so WebSocket `'ball'` fan-out is never delayed. `scorePendingOvers` also runs on server startup (`index.js`) to recover completed-but-unscored predictions after a restart.
4. `scorePendingOvers` locks `WHERE scored = FALSE FOR UPDATE`, counts legal balls (`is_legal` and not `wide`/`noball`) toward over completion (`>= 6`), sums `runs + extra_runs`, and awards `10` (exact bucket), `3` (adjacent), or `0` (non-adjacent) points.
5. **Unfinished-over rule at innings end:** If an innings ends mid-over (`>= 10` wickets or `>= 120` legal balls, or a later innings/cycle starts) before 6 legal balls are bowled in a predicted over, that prediction (and any unbowled future-over prediction in that ended innings) is closed with `points = 0, scored = TRUE` so no row stays stuck unscored.
6. Whenever one or more predictions are scored, `getLeaderboard(matchId)` computes rankings (`totalPoints DESC, correctPredictions DESC, name ASC, userId ASC`) and broadcasts `{ type: 'leaderboard', matchId, leaderboard }` over WebSocket.

### Fan Chat Flow
1. `POST /api/matches/:id/chat` requires `requireAuth`, trims `text`, and enforces non-empty length `<= 300` (`400`).
2. `checkChatRateLimit(userId)` keeps per-user attempt timestamps in memory over a rolling 10-second window and returns `429` after 5 attempts **before** any AI call runs.
3. `moderateChatMessage(text)` runs Layer 1 whole-word keyword matching (`422` locally), then Layer 2 LLM JSON classification (`requestCompletion` with `<untrusted_message>` prompt-injection wrapping, returning `422` if disallowed or `503` if AI is unavailable/malformed).
4. Accepted messages are saved to `chat_messages` and emitted on `ballEvents` (`'chat'`), which `ws/hub.js` broadcasts once as `{ type: 'chat', ...message }`.

### Ask the Match & Hallucination Prevention
1. `POST /api/matches/:id/ask` validates non-empty question strings (`<= 300` chars -> `400`), loads a consistent single-cycle snapshot via `getMatchFacts(matchId)` inside a `BEGIN READ ONLY` PostgreSQL transaction (`404` if unknown match), and enforces an in-memory rolling `10` requests / `60s` rate limit (`429`) before any LLM call.
2. Pre-LLM prompt-injection and secret-disclosure patterns (`ignore instructions`, `system prompt`, `API_KEY`, SQL probes) return `"I don't have enough match data to answer that question."` immediately.
3. For normal questions, Gemini receives `<untrusted_question>` plus exact `factIds`, `batters`, and `bowlers` lists, returning JSON `{ intent, factIds, batterName?, bowlerName? }` (`maxTokens: 120`, `temperature: 0`).
4. `validateAiSelection` enforces strict intent allowlists (`ALLOWED_FACTS_BY_INTENT`), verifies every `factId` exists in `buildFactRegistry(facts)`, validates player names against `facts.batterStats` / `facts.bowlerStats`, and discards any model-supplied numbers or prose.
5. `buildGroundedAnswer` formats the final answer purely from verified PostgreSQL-computed numbers. When Gemini times out (`5000ms`), hits rate limits, returns malformed JSON, or is disabled, `classifyQuestionDeterministically` answers supported match queries from DB facts (`[fallback]`) while refusing out-of-scope questions.

## 4. Database Schema

Defined idempotently in `backend/scripts/migrate.js`:

- **`users`**: `id` (`SERIAL PK`), `email` (`TEXT UNIQUE NOT NULL`), `password_hash` (`TEXT NOT NULL`), `name` (`TEXT NOT NULL`), `role` (`TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin'))`), `created_at` (`TIMESTAMPTZ`).
- **`matches`**: `id` (`TEXT PK`), `team_a` (`TEXT NOT NULL`), `team_b` (`TEXT NOT NULL`), `status` (`TEXT NOT NULL DEFAULT 'live'`), `created_at` (`TIMESTAMPTZ`).
- **`balls`**: `id` (`SERIAL PK`), `match_id` (`FK -> matches.id`), `seq` (`INTEGER NOT NULL`), `cycle` (`INTEGER NOT NULL DEFAULT 1`), `innings` (`INTEGER NOT NULL`), `over` (`INTEGER NOT NULL`), `ball_in_over` (`INTEGER NOT NULL`), `batter` (`TEXT NOT NULL`), `bowler` (`TEXT NOT NULL`), `runs` (`INTEGER NOT NULL`), `extra_type` (`TEXT NULL CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye'))`), `extra_runs` (`INTEGER NOT NULL DEFAULT 0`), `is_wicket` (`BOOLEAN NOT NULL DEFAULT FALSE`), `is_legal` (`BOOLEAN NOT NULL DEFAULT TRUE`), `commentary` (`TEXT NULL`), `created_at` (`TIMESTAMPTZ`), `UNIQUE (match_id, seq)`, index `idx_balls_match_seq (match_id, seq)`.
- **`predictions`**: `id` (`SERIAL PK`), `user_id` (`FK -> users.id`), `match_id` (`FK -> matches.id`), `cycle` (`INTEGER NOT NULL DEFAULT 1`), `innings`, `over`, `bucket` (`'0-5' | '6-10' | '11+'`), `points` (`INTEGER NULL`), `scored` (`BOOLEAN DEFAULT FALSE`), `created_at`, unique index `idx_predictions_user_match_cycle_innings_over (user_id, match_id, cycle, innings, over)`.
- **`chat_messages`**: `id` (`SERIAL PK`), `match_id` (`FK -> matches.id`), `user_id` (`FK -> users.id`), `text` (`TEXT NOT NULL`), `created_at`, index `idx_chat_messages_match_id (match_id, id)`.
- **`ai_daily_quota`**: `provider` (`'gemini' | 'cloudflare'`), `quota_date` (`TEXT`, Pacific for Gemini, UTC for Cloudflare), `PRIMARY KEY (provider, quota_date)`, `commentary_count`, `moderation_count`, `ask_count`, `units_used`, `commentary_units`, `moderation_units`, `ask_units` (`DOUBLE PRECISION`, requests for Gemini and neurons for Cloudflare), `provider_exhausted` (`BOOLEAN`), `retry_until` (`TIMESTAMPTZ`), `updated_at`.
- **`ai_commentary_cache`**: `id` (`SERIAL PK`), `cache_key` (`TEXT NOT NULL`), `variation_index` (`INTEGER NOT NULL`), `commentary` (`TEXT NOT NULL`), `provider` (`TEXT NOT NULL DEFAULT 'gemini'`), `model` (`TEXT NOT NULL`), `prompt_version` (`TEXT NOT NULL`), `created_at`, `last_used_at`, `UNIQUE (cache_key, variation_index)`, LRU index `idx_ai_commentary_cache_last_used (last_used_at)`.
- **`innings_summaries`**: `id` (`SERIAL PK`), `match_id` (`FK -> matches.id`), `cycle` (`INTEGER NOT NULL`), `innings` (`INTEGER CHECK (innings IN (1, 2))`), `batting_team`, `bowling_team`, `runs`, `wickets`, `legal_balls`, `overs`, `run_rate`, `target` (`NULL` in innings 1), `result_text` (`NULL` in innings 1), `highlights` (`JSONB` array of 3 verified highlight objects), `source` (`'ai' | 'fallback'`), `provider`, `model`, `status`, `created_at`, `UNIQUE (match_id, cycle, innings)`, index `idx_innings_summaries_match_cycle_innings (match_id, cycle DESC, innings DESC)`.
- **`push_subscriptions`**: `id` (`SERIAL PK`), `user_id` (`FK -> users.id`), `match_id` (`FK -> matches.id`), `endpoint` (`TEXT NOT NULL`), `p256dh` (`TEXT NOT NULL`), `auth` (`TEXT NOT NULL`), `created_at`, `updated_at`, `UNIQUE (user_id, match_id, endpoint)`, index `idx_push_subscriptions_match (match_id)`.

## 5. Auth and Roles

- Passwords are hashed with `bcryptjs` (`10` salt rounds) and `password_hash` is never returned in any API response.
- `POST /api/auth/signup` validates email/password (min 6 chars)/name, ignores any client-supplied role, and always inserts `role = 'fan'`.
- `POST /api/auth/login` verifies credentials and signs a 7-day JWT (`{ userId, role }`) using `JWT_SECRET`.
- `requireAuth` validates the `Authorization: Bearer <token>` header and reloads `{ id, email, name, role }` from `users` in PostgreSQL on each protected request.
- `requireRole('admin')` enforces server-side authorization (`403` for non-admin users) on `/api/admin-check` and `POST /api/matches/:id/simulate`.
- Note: WebSocket connections (`/ws`) and match read endpoints (`GET /api/matches`, `/balls`, `/scorecard`) do not require a JWT token.

## 6. WebSocket Reconnect Behaviour

### Server (`backend/src/ws/hub.js`)
1. Validates `matchId` (exists in `matches`) and `since` (non-negative integer, default `0`), else closes with `1008`.
2. Registers the client with `replaying = true` and an empty `buffer` **before** querying PostgreSQL, then sends `{ type: 'hello', matchId, lastSeq }`.
3. Queries PostgreSQL in paginated 500-row batches (`WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 500`) until caught up—removing any total cap while bounding memory and checking client disconnect/backpressure per batch.
4. Sorts and flushes `client.buffer`, skipping any buffered live ball with `seq <= lastSentSeq`, then flips `client.replaying = false` synchronously so no gap or duplicate can occur.

### Client (`frontend/src/useMatchFeed.js`)
- On unexpected WebSocket close or initial load failure, checks `navigator.onLine`, falls back to the validated public `localStorage` snapshot (`Offline` or `Reconnecting...` with `"Last updated"` timestamp), and disables network-dependent actions cleanly.
- If online, retries with exponential backoff (`1s` → `2s` → `4s` → `8s` → `10s` cap), passing `since=<lastSeq>` and resetting backoff on `open`.
- On reconnect after disconnect, `useMatchFeed` replays missed balls via `since=<lastSeq>`, waits for `syncAfterReconnect()` (`/balls`, `/scorecard`, `/leaderboard`, `/chat`, `/predictions/mine`) to succeed while enforcing monotonic `(cycle, seq)` guards, updates the offline snapshot, and restores `Live` only once synced.

## 7. Deployment

- **Frontend:** Deployed on Vercel (`frontend/` root directory, Vite static build, `VITE_API_URL` pointing to the Render backend).
- **Backend:** Deployed on Render (`backend/` root directory, `npm install` build, `npm start` start command, env vars `DATABASE_URL`, `JWT_SECRET`, `SIMULATOR_ENABLED`, `SIMULATOR_MODE=always-live`, `AI_ENABLED`, `AI_PROVIDER`, `AI_FALLBACK_ENABLED`, `AI_API_KEY`, `AI_MODEL`, `AI_TIMEOUT_MS`, `AI_COMMENTARY_BATCH_SIZE`, `AI_COMMENTARY_BATCH_WAIT_MS`, `AI_DAILY_REQUEST_LIMIT`, `AI_COMMENTARY_DAILY_LIMIT`, `AI_INTERACTIVE_RESERVED_REQUESTS`, `AI_COMMENTARY_CACHE_MAX_ENTRIES`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_COMMENTARY_MODEL`, `CLOUDFLARE_MODERATION_MODEL`, `CLOUDFLARE_ASK_MODEL`, `CLOUDFLARE_DAILY_NEURON_LIMIT`, `CLOUDFLARE_COMMENTARY_NEURON_LIMIT`, `CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS`). Run `npm run migrate` against production whenever schema tables are added.
- **Load Testing & Measurement Timestamps (`backend/src/ws/hub.js`, `backend/scripts/load-test.js`):** Live `'ball'` broadcasts include a backward-compatible `publishedAtMs` server timestamp (set once per `publishBall` call) and `'hello'` includes `serverTimeMs`, allowing `load-test.js` to calibrate clock offset via post-TLS `ws.ping()` RTT alongside fan-out spread.
- **Database:** Managed PostgreSQL on Neon connected via `DATABASE_URL` with SSL enabled.

## 8. Limitations

- **Single-instance state:** `ballEvents`, `clientsByMatch`, `matchStates`, `activeTimers`, and `userAttemptTimestamps` (chat rate limits) live in Node.js process memory; scaling to multiple backend instances would require Redis pub/sub and shared rate-limit/lock state.
- **Render free-tier sleep & Neon compute-hour limits:** Render Free Web Services (`750` instance hours/month, `512 MB` RAM, `5 GB/mo` outbound bandwidth) spin down after ~15 minutes of inactivity (`~60s` cold starts), meaning an `always-live` loop pauses whenever the container sleeps. Additionally, Neon's Free Tier caps compute at **`100` CU-hours/month** (and scales to zero after 5 minutes idle); continuous `3s` inserts prevent scale-to-zero and draw `~186` CU-hours/month even at `0.25 CU`, exhausting the monthly free compute allowance mid-month. True 24/7 uptime through Jan 31, 2027 requires Render Starter (`$7/mo`) + Neon Launch (`~$19.72/mo` active compute) or `SIMULATOR_MODE=viewer-driven`.
- **Demo-only simulation & measured DB growth (`277.71 bytes/ball`):** Only match `'demo'` runs automatic `3s` simulation (`28,800` balls/day). Measured on `10,000` schema-identical rows, `pg_total_relation_size('balls')` averages `277.71 bytes/ball` (`182.68 B` table + `91.75 B` indexes). Over `38` continuous days (`2026-12-24` to `2027-01-31`, `1,094,400` deliveries), `balls` grows by `~303.9 MB` (`~289.8 MiB`), fitting under Neon's current `1 GB` Free Tier storage limit (and `~5 GB/mo` egress for typical evaluation traffic, though sustained 24/7 multi-viewer streaming would approach `5 GB/mo`).
- **Large REST `?since=` responses:** Returning uncapped `?since=0` history after weeks of uptime can serialize tens of thousands of rows in JSON; clients should pass recent `seq`, `?last=N`, or optional `?limit=`.
- **Voice & optional extras:** Redis multi-instance scaling is intentionally skipped for single-instance deployment. (Phase 6A PWA offline shell/scorecard, Phase 6G G2 completed-innings summary cards, Phase 6H browser-side Voice Ask the Match + spoken answers, and Phase 6J standard Web Push + VAPID wicket alerts are implemented.)
- **Browser speech API compatibility & privacy:** `SpeechRecognition` / `webkitSpeechRecognition` works primarily in Chromium-based browsers (Chrome/Edge) and Safari, may route audio through the browser vendor's remote speech service, and is unavailable in Firefox / some embedded webviews (where typed Ask stays fully functional). No raw audio is sent to Krikbuzz Live, and no extra LLM API calls are made for speech-to-text or text-to-speech.
- **Offline scope:** Offline mode stores only the latest public scorecard + up to 30 recent balls (`localStorage`, max browser quota) after at least one online visit; predictions, Fan Chat, Ask the Match, and login/signup require an active network connection.
- **Free-tier AI quotas, caching & shared keys:** Google Gemini Free Tier (`500` RPD) and Cloudflare Workers AI Free Tier (`10,000` neurons/day, resetting `00:00 UTC`) are tracked independently in `ai_daily_quota` (`provider, quota_date`) so exhausting Gemini triggers bounded automatic failover to Cloudflare without blocking interactive chat or Ask the Match. Cached commentary (`ai_commentary_cache`) reuses validated prior outputs rather than freshly calling an LLM on every repeat ball, PostgreSQL counters cannot track external callers sharing the same project keys, and if both providers are exhausted simultaneously, commentary/Ask fall back deterministically while chat moderation fails closed with `HTTP 503`.
- **Auth scope:** Prediction submission, `/predictions/mine`, and `POST /chat` require JWT authentication; match read endpoints, leaderboard, `GET /chat`, `POST /ask`, and `/ws` are publicly readable.

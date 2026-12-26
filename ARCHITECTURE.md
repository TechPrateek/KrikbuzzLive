# Architecture

Short overview of how Krikbuzz Live is wired together.

```mermaid
flowchart LR
  User["Browser / PWA (Vercel)"] -->|HTTPS REST| API["Express API (Render)"]
  User <-->|"WSS /ws?matchId=demo&since=seq"| Hub["WebSocket Hub (ws)"]
  Sim["Simulator (3s tick)"] -->|"INSERT + lock"| DB[("PostgreSQL (Neon)")]
  Sim -->|ballEvents| Hub
  Sim -->|ballEvents| Pred["Prediction Scorer"]
  Sim -->|ballEvents| Comm["Commentary Worker"]
  Pred -->|leaderboard| Hub
  Comm -->|Cache & Quota| DB
  Comm -->|REST + Timeout| AI["AI Router (Cloudflare / Gemini)"]
  Comm -->|commentary| Hub
  API -->|Moderation & Ask| AI
  API -->|SQL| DB
```

## Main Modules

### Backend (`backend/src/`)
- `index.js` & `app.js` — creates the HTTP server, attaches Express + WebSocket hub, enables CORS allowlist, disables `x-powered-by`, starts the simulator (`always-live` by default), and recovers unscored predictions.
- `db.js` — shared `pg.Pool` using `DATABASE_URL` with SSL.
- `routes/` — `health.js` (zero DB queries), `auth.js` (signup/login), `matches.js` (balls, scorecard, predictions, leaderboard, chat, ask, summaries, push, admin simulate).
- `middleware/auth.js` — verifies JWT (`JWT_SECRET`) and reloads the user from PostgreSQL for `requireAuth` / `requireRole`.
- `services/simulator.js` — `India` vs `Australia` 11-batter / 5-bowler rosters, strike/over rotation, immediate chase completion when `runs >= target`, cycle rollover, monotonic `seq`, per-match promise lock, and `always-live` / `viewer-driven` modes.
- `services/scorecard.js` — pure scorecard calculation (runs, wickets, legal balls, overs, run rate, top scorer).
- `services/predictions.js` — transactional over locking (`SELECT ... FOR UPDATE`), auto-scoring after each over (`10` / `3` / `0` pts), unfinished-over cleanup at innings end, leaderboard ranking.
- `services/chat.js` & `services/moderation.js` — 300-char limit, `5` attempts/`10s` rate limit (`429`), whole-word filter, then AI moderation (`422` disallowed, `503` if all providers fail).
- `services/ai.js`, `services/providers/cloudflare.js`, `services/aiQuota.js` — bounded failover across Cloudflare Workers AI and Gemini with independent daily quotas persisted in `ai_daily_quota`.
- `services/commentary.js` & `services/commentaryCache.js` — batches uncached balls when viewers are online, checks/reuses validated factual lines from `ai_commentary_cache`, and falls back locally without blocking the 3s simulator.
- `services/matchFacts.js`, `services/askMatch.js`, `services/inningsSummary.js` — read-only single-cycle DB snapshots; AI only selects allowed `intent` / `factIds` while Node builds every answer and 3-highlight innings summary strictly from PostgreSQL data.
- `services/pushNotifications.js` — standard Web Push (`web-push` + VAPID), HTTPS endpoint allowlist, deduplication, async wicket sends, and `404`/`410` cleanup.
- `ws/hub.js` — tracks clients per match, fans out serialized JSON once, runs 30s ping/pong heartbeat, and replays missed balls safely without gaps or duplicates.

### Frontend (`frontend/src/`)
- `api.js` — REST helper, `WS_URL` derivation, safe `localStorage` auth storage.
- `useMatchFeed.js` — loads initial state, opens one WebSocket with `since=<lastSeq>`, deduplicates `ball` (`seq`) and `chat` (`id`), debounces scorecard refreshes (`300ms`), backs off reconnects, and syncs REST before restoring `Live`.
- `offlineScorecard.js` — stores only the public scorecard + up to 30 public balls in `localStorage` with monotonic `(cycle, seq)` checks.
- `vite.config.js` — build-time plugin generating versioned `dist/sw.js` (app shell caching + `push` / `notificationclick`; never caches `/api/*`, `/ws`, or auth requests).
- `speech.js`, `useSpeechRecognition.js`, `push.js`, `useInstallPrompt.js` — optional Voice Ask, Web Push subscription helpers, and PWA install prompt.
- `components/` — focused UI cards for auth, scoreboard, ball feed, innings summary, predictions, leaderboard, fan chat, Ask the Match, and wicket alerts.

## Data Flow & WebSocket Reconnect

1. Every 3s `simulator.js` inserts a ball into PostgreSQL and emits `ball` on `ballEvents`.
2. `ws/hub.js` broadcasts the pre-serialized JSON immediately to open clients (`publishedAtMs` included for latency checks).
3. In parallel via `setImmediate`, predictions score completed overs, commentary batches/caches lines, innings summaries check completion, and wicket pushes fire.
4. On WebSocket connect with `since=N`: client starts in `replaying` state (buffering live balls) → server sends `hello` and replays `seq > N` in 500-row batches → flushes buffered balls with `seq > lastSentSeq` → marks client `live`.

## Database Tables (`backend/scripts/migrate.js`)

- `users` — accounts with `bcrypt` hashes and `'fan' | 'admin'` role
- `matches` — match metadata (`demo`: India vs Australia)
- `balls` — deliveries with `UNIQUE(match_id, seq)` and `(match_id, seq)` index
- `predictions` — user picks unique per `(user_id, match_id, cycle, innings, over)`
- `chat_messages` — accepted fan chat messages
- `ai_daily_quota` — per-provider daily usage and exhaustion flags (`provider, quota_date`)
- `ai_commentary_cache` — reusable AI commentary keyed by ball facts, provider, model, and prompt version
- `innings_summaries` — persisted 3-highlight summaries unique per `(match_id, cycle, innings)`
- `push_subscriptions` — per-user Web Push endpoints and encryption keys

## Limits

- **Single process:** WebSocket rooms, `ballEvents`, and rate-limit windows live in memory (no Redis).
- **Free tiers:** Render Free sleeps after 15m idle (~60s cold start), and Neon Free allows `100` CU-hours/month vs ~186 CU-hours/month for uninterrupted 24/7 `3s` writes. `balls` grows ~304 MB over 38 continuous days (`~278 bytes/ball`).
- **AI quotas:** Daily caps are shared per API key; app-level counters cannot see external callers.
- **Browser APIs:** `SpeechRecognition` support varies by browser; iOS Web Push requires adding the PWA to the Home Screen first.

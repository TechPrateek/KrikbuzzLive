# Krikbuzz Live — Beginner-Friendly Technical Walkthrough

This guide walks through how **Krikbuzz Live** works end-to-end using the actual files in this repository. Use it to explain architecture decisions clearly during your demo or viva.

---

## 1. High-Level Architecture (1-Minute Pitch)

Krikbuzz Live is a real-time cricket match centre split into three simple parts:
- **Frontend (`frontend/`):** React 18 + Vite PWA hosted on **Vercel**. Opens one WebSocket connection to stream live balls, commentary, predictions, leaderboard updates, fan chat, and completed-innings summaries.
- **Backend (`backend/`):** Plain Node.js + Express + `ws` hosted on **Render**. Runs a continuous simulated match (`demo`), enforces JWT auth + roles, computes cricket statistics in JavaScript, routes AI requests across **Cloudflare Workers AI** and **Google Gemini**, and sends opt-in **Web Push** wicket alerts.
- **Database (PostgreSQL on Neon):** Single source of truth for `users`, `matches`, `balls`, `predictions`, `chat_messages`, `ai_daily_quota`, `ai_commentary_cache`, `innings_summaries`, and `push_subscriptions` (`backend/scripts/migrate.js`).

---

## 2. How a Live Ball Flows Through the System

1. **Generate & Save (`backend/src/services/simulator.js`):**
   - Every `3000ms` (in `always-live` mode), `insertSimulatedBalls()` locks the match row with `SELECT ... FOR UPDATE`, computes the next ball via `nextBall()`, inserts into `balls` with an ever-increasing `seq`, commits, and emits `ballEvents.emit('ball', savedBall)`.
   - `TEAM_ROSTERS` holds full 11-batter / 5-bowler squads for `India` and `Australia`. `getInningsRosters()` swaps teams properly for innings 2. `advanceCreaseState()` rotates strike on odd runs, keeps strike on dots/boundaries/wides, replaces dismissed batters without repeating, and swaps ends at over completion. Chases end immediately once `runs >= target`.
2. **Instant Fan-Out (`backend/src/ws/hub.js`):**
   - Listens to `'ball'`, runs `JSON.stringify` **once**, and sends that same string to every open socket subscribed to `'demo'` (measured avg `29.8 ms` spread across 50 live Render clients).
   - **Reconnect replay (zero gaps, zero duplicates):** Clients connect with `/ws?matchId=demo&since=<lastSeq>`. The server buffers live balls *before* querying PostgreSQL in 500-row batches, replays missed balls, flushes buffered balls with `seq > lastSentSeq`, then flips to live mode synchronously.
3. **Async Side Effects (Never Block the 3s Feed!):**
   - **Predictions (`backend/src/services/predictions.js`):** Runs via `setImmediate`, awards `10` (exact) / `3` (adjacent) / `0` (wrong or unfinished over at innings end) points, and emits `'leaderboard'`.
   - **AI Commentary (`backend/src/services/commentary.js`):** Checks `ai_commentary_cache` first, batches up to `3` uncached balls when viewers are active, calls the AI router asynchronously, saves `balls.commentary`, and emits `'commentary'` (without duplicating `'ball'`).
   - **G2 Innings Summary (`backend/src/services/inningsSummary.js`):** Triggers after 20 overs, 10 wickets, or a successful chase. Computes verified stats from one `REPEATABLE READ` snapshot and asks AI to choose **3 distinct fact IDs**—never letting the LLM write numbers.
   - **Wicket Push (`backend/src/services/pushNotifications.js`):** Runs via `setImmediate` only on `is_wicket === true`. Sends standard Web Push (`web-push` + VAPID) with exact ball-time score (`seq <= ball.seq`), bounded concurrency (`5`), and automatic `404`/`410` cleanup. Zero AI calls.

---

## 3. Security, Grounding & Reliability Talking Points

- **Auth & Roles (`routes/auth.js`, `middleware/auth.js`):** Passwords hashed with `bcryptjs`; 7-day JWTs signed with `JWT_SECRET`. `signup` always forces `role = 'fan'`. `requireAuth` reloads the user from PostgreSQL on every request, and `requireRole('admin')` protects `/api/admin-check` and `POST /simulate`. Old default admin password was rotated via `scripts/rotate-admin-password.js`.
- **Prediction Race Protection:** Both `simulator.js` and `predictions.js` lock the `matches` row with `FOR UPDATE`, so a ball cannot sneak in during the prediction lock check.
- **No-Hallucination AI (`askMatch.js`, `inningsSummary.js`, `commentaryCache.js`):**
  - Numbers and stats are **always** computed in JavaScript/SQL inside a `REPEATABLE READ` transaction.
  - Prompt injections and secret probes are rejected before any LLM call.
  - For **Ask the Match**, the LLM only picks an `intent` and `factIds`; the backend builds the answer sentence.
  - For **Chat Moderation**, Layer 1 blocks obvious keywords locally; Layer 2 classifies `<untrusted_message>` via AI (`422` if abusive, fail-closed `503` if all providers fail).
- **Multi-Provider AI Failover & Quotas (`ai.js`, `aiQuota.js`, `providers/cloudflare.js`):**
  - Independent PostgreSQL budgets: Gemini (`450` RPD, Pacific midnight reset) and Cloudflare (`9,000` neurons/day, UTC midnight reset).
  - Automatic failover on exhausted quota, `429`, `401`/`403`, timeout, or malformed JSON. Valid rejections (`allowed: false`, `unsupported`) **never** fail over to override safety.
- **SSRF Protection on Web Push (`pushNotifications.js`):** Only HTTPS endpoints on documented browser push hosts (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`) are accepted; private IPs, `localhost`, and metadata URLs return `400`.

---

## 4. Frontend & PWA Highlights

- **Single Realtime Hook (`frontend/src/useMatchFeed.js`):** One WebSocket handles `hello`, `ball`, `commentary`, `leaderboard`, `chat`, and `innings_summary`. Deduplicates by `seq` (balls) / `id` (chat) / `(cycle, innings)` (summaries). Reconnects with exponential backoff (`1s..10s`).
- **Offline Scorecard (`frontend/src/offlineScorecard.js`, `vite.config.js`):** Production build generates a versioned `dist/sw.js` that caches the app shell (never `/api/`, `/ws`, or `Authorization` requests) and persists the latest public scoreboard snapshot monotonically in `localStorage`.
- **Voice Ask the Match (`src/speech.js`, `src/useSpeechRecognition.js`, `AskMatch.jsx`):** Uses browser `SpeechRecognition` (`en-IN`) for opt-in, editable transcripts (no raw audio uploaded to our backend) and `SpeechSynthesis` to read exact grounded answers aloud.
- **Wicket Alerts (`src/push.js`, `WicketAlerts.jsx`):** Requests notification permission only on button click, subscribes via `PushManager`, and supports clean unsubscribe.

---

## 5. Honest Limitations to Mention Upfront

- **Free-tier hosting:** Render Free sleeps after `15m` idle (`~60s` cold start) and Neon Free caps compute at `100 CU-h/month` (`~186 CU-h/month` if `3s` writes run 24/7). Always-on through Jan 31, 2027 needs Render Starter + Neon Launch (or `SIMULATOR_MODE=viewer-driven`).
- **Single-instance design:** Redis was intentionally skipped; rate-limit windows and dedupe sets stay in process memory.
- **Browser APIs:** Voice recognition works best on Chrome/Edge/Safari over HTTPS (typed Ask always works). iOS Safari requires Add to Home Screen before Web Push alerts can be enabled.
- **Live Push activation:** Remember to confirm `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (`mailto:...`) are set and redeployed on Render before demoing live background wicket notifications!

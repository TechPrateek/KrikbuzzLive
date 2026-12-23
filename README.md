# Krikbuzz Live

A real-time cricket match centre with live ball-by-ball scoreboard updates and WebSocket streaming.

## Live Demo

- **Frontend (Vercel):** https://frontend-sandy-zeta-affiiuywfj.vercel.app
- **Backend (Render):** https://krikbuzzlive-n72c.onrender.com
- **Health Check:** https://krikbuzzlive-n72c.onrender.com/api/health
- **Demo Fan Login:** `fan@krikbuzz.test` / `Fan@123`

> **Note:** The backend runs on Render's free tier, so the first request after an idle period can take about a minute while the service wakes up.

## Required Environment Variables

Create `.env` files from the `.env.example` templates before running locally (never commit `.env` files):

- **Backend (`backend/.env`):**
  - `PORT` — HTTP server port (defaults to `4000`)
  - `DATABASE_URL` — PostgreSQL connection string
  - `JWT_SECRET` — secret used to sign 7-day JWT tokens
  - `SIMULATOR_ENABLED` — set to `false` to disable automatic ball simulation (`true` by default)
  - `AI_ENABLED` — set to `false` to disable external LLM calls (`true` by default)
  - `AI_PROVIDER` — `gemini` (default) or `groq`
  - `AI_API_KEY` — server-side API key for the chosen provider (never expose in frontend)
  - `AI_MODEL` — model name (defaults to `gemini-3.5-flash-lite` for Gemini or `llama-3.1-8b-instant` for Groq)
  - `AI_TIMEOUT_MS` — per-request timeout in ms (defaults to `5000`)
  - `AI_COMMENTARY_MIN_INTERVAL_MS` — minimum interval in ms between AI commentary requests (defaults to `5000` to preserve free-tier RPM headroom for chat moderation)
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
The frontend runs on `http://localhost:5173`. It uses `useMatchFeed` over one WebSocket (`/ws`) to render live balls, scoreboard, over predictions, leaderboard, and fan chat, and re-syncs missed state on reconnect.

## API Endpoints

- `GET /api/health` — service health check (no database query)
- `POST /api/auth/signup` / `POST /api/auth/login` — fan signup and JWT login
- `GET /api/me` / `GET /api/admin-check` — auth and role verification endpoints
- `GET /api/matches` — list matches with current-innings scorecard
- `GET /api/matches/:id/balls?last=<1..200>` or `?since=<seq>` — fetch recent balls (`last` takes priority over `since`)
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
- **4-step reconnect replay:**
  1. Mark the new client as `replaying` and buffer incoming live balls for it.
  2. Query PostgreSQL for missed balls (`seq > since`, ascending, max 5000) and send them in order while tracking `lastSentSeq`.
  3. Flush buffered live balls, skipping any with `seq <= lastSentSeq`.
  4. Mark the client `live` so future balls send only when `seq > lastSentSeq`.

## How the Simulator Works

1. The `demo` ball simulator starts (with an immediate first ball, then every 3 seconds) when touched by a WebSocket connect or a match REST request (`GET /api/matches`, `/balls`, `/scorecard`), and never pauses while WebSocket viewers are connected.
2. After the last viewer disconnects or after the last REST touch, it keeps running for a 180-second idle window and then pauses automatically; `/api/health` never wakes it and makes zero DB queries.
3. Match state (`seq`, `cycle`, `innings`, legal balls, wickets) persists in PostgreSQL, looping into a new `cycle` after innings 2 (~10s pause) and resuming cleanly without duplicate `seq`.

## AI Commentary & Moderation

- **Provider:** Configured via `AI_PROVIDER=gemini` (`gemini-3.5-flash-lite` with `thinkingLevel: minimal`, default) or `AI_PROVIDER=groq` (`llama-3.1-8b-instant`), called via Node `fetch` with `AbortController` timeouts (`AI_TIMEOUT_MS`).
- **Async Commentary:** Runs in a bounded queue (`MAX_QUEUE_SIZE=20`, `MAX_CONCURRENCY=2`, deduplicated by `matchId:seq`) triggered via `setImmediate` after `'ball'` broadcast, saving to `balls.commentary` and emitting `{ type: "commentary" }`. Requests are paced by `AI_COMMENTARY_MIN_INTERVAL_MS` (`5000` ms default, capping commentary at ~12 RPM so Layer 2 chat moderation keeps free-tier RPM headroom). On timeout, HTTP `429` cooldown (`15s`), pacing skip, missing key, or invalid output, deterministic fallback commentary is stored instead.
- **2-Layer Chat Moderation:** Rate limit (`5` attempts / `10s` -> `429`) runs first; Layer 1 checks whole-word keywords (`422`); Layer 2 calls the LLM with `<untrusted_message>` delimiters (`422` if disallowed, `503` retryable error if AI is unavailable).
- **Grounded Ask the Match (`POST /api/matches/:id/ask`):**
  1. **Match Facts Retrieval:** `matchFacts.js` runs one read-only PostgreSQL transaction to build a single-cycle snapshot (score, top scorer, batter/bowler stats, boundaries, extras, last completed over, target/required runs) using JavaScript + `computeScorecard`.
  2. **Intent & Fact Selection:** Gemini classifies `<untrusted_question>` into an allowed `intent` and canonical `factIds` (`jsonMode: true`) — never generating scores or player numbers.
  3. **Hallucination Prevention:** Prompt-injection/secret probes are rejected before any AI call; returned `intent` and `factIds` are validated against the snapshot; unknown players and model-supplied numbers are rejected; unsupported queries return `"I don't have enough match data to answer that question."`.
  4. **Quota & Deterministic Fallback:** Per-client rate limiting (`10` req / `60s` -> `429`) runs before Gemini calls; background commentary pacing (`5000ms`) reserves quota headroom; if Gemini times out (`5000ms`) or is unavailable, supported match questions fall back to deterministic DB-backed classification while out-of-scope questions stay refused.

## AI Usage Log

- Used an AI coding assistant (Antigravity / Gemini) to implement the Express + PostgreSQL + WebSocket backend, React + Vite frontend, unit/integration tests, Phase 5A AI commentary & moderation, and Phase 5B grounded Ask the Match Q&A.
- Verified Phase 5A and Phase 5B both offline (`node:test` mocked AI, fallback, and guardrail suites) and live against Google Gemini (`gemini-3.5-flash-lite`) with real PostgreSQL persistence and end-to-end Chrome UI tests.

## Test Logins

| Role  | Email                  | Password    |
|-------|------------------------|-------------|
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   |
| Admin | `admin@krikbuzz.test`  | `Admin@123` |

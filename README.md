# Krikbuzz Live

A real-time cricket match centre with live ball-by-ball commentary, over predictions, and fan chat.

## How to run (Backend - Phase 1)

1. Go to the backend directory and install dependencies:
   ```bash
   cd backend
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in your PostgreSQL `DATABASE_URL` and a `JWT_SECRET`:
   ```bash
   cp .env.example .env
   ```

3. Run database migrations and seed demo data:
   ```bash
   npm run migrate
   npm run seed
   ```

4. Start the development server:
   ```bash
   npm run dev
   ```

The server runs on `http://localhost:4000` by default.

## Frontend

1. Mobile-first React + Vite UI (`cd frontend`, `npm install`, `cp .env.example .env`, `npm run dev`) running on `http://localhost:5173`.
2. Connects to `VITE_API_URL` for auth (`/api/auth/login`, `/api/auth/signup`), initial balls (`?last=30`), and scorecard refreshes.
3. `useMatchFeed` opens a WebSocket to `/ws?matchId=demo&since=<lastSeq>`, deduplicates deliveries, and debounces scorecard updates.
4. Handles offline/online transitions and exponential-backoff reconnects (`1s` to `10s`) while replaying missed balls without gaps.

## API Endpoints

- `GET /api/health` — service health check
- `POST /api/auth/signup` / `POST /api/auth/login` — fan signup and JWT login
- `GET /api/me` / `GET /api/admin-check` — auth and role verification endpoints
- `GET /api/matches` — list matches with current-innings scorecard
- `GET /api/matches/:id/balls?since=<seq>` — fetch balls with `seq > since` (max 1000)
- `GET /api/matches/:id/scorecard` — current cycle scorecard for innings 1 and 2
- `POST /api/matches/:id/simulate` — admin-only immediate simulation (`{ count: 1..60 }`, default `6`)

## Realtime (WebSocket)

- **URL:** `ws://localhost:4000/ws?matchId=<id>&since=<seq>` (`matchId` required; `since` defaults to `0`).
- **Messages:**
  - On connect: `{ "type": "hello", "matchId": "...", "lastSeq": <latest seq in DB> }`
  - On each ball: `{ "type": "ball", "seq": <integer>, ...all ball fields }`
- **4-step reconnect replay:**
  1. Mark the new client as `replaying` and buffer incoming live balls for it.
  2. Query PostgreSQL for missed balls (`seq > since`, ascending, max 5000) and send them in order while tracking `lastSentSeq`.
  3. Flush buffered live balls, skipping any with `seq <= lastSentSeq`.
  4. Mark the client `live` so future balls send only when `seq > lastSentSeq`.

## How the simulator works

1. On startup (unless `SIMULATOR_ENABLED=false`), the server resumes from the last `seq` in PostgreSQL and inserts one realistic random ball every 3 seconds for match `demo`.
2. Innings 1 runs up to 20 overs or 10 wickets before switching to innings 2; after innings 2 ends, it pauses ~10 seconds and loops into a new `cycle` without wiping old rows.
3. Each inserted ball emits a `'ball'` event on `ballEvents` for real-time WebSocket broadcasting.

## Test logins

| Role  | Email                  | Password  |
|-------|------------------------|-----------|
| Admin | `admin@krikbuzz.test`  | `Admin@123` |
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   |

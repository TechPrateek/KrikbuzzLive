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
The frontend runs on `http://localhost:5173`.

## API Endpoints

- `GET /api/health` — service health check (no database query)
- `POST /api/auth/signup` / `POST /api/auth/login` — fan signup and JWT login
- `GET /api/me` / `GET /api/admin-check` — auth and role verification endpoints
- `GET /api/matches` — list matches with current-innings scorecard
- `GET /api/matches/:id/balls?last=<1..200>` or `?since=<seq>` — fetch recent balls (`last` takes priority over `since`)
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

## How the Simulator Works

1. The `demo` ball simulator runs only while at least one WebSocket viewer is connected, inserting one ball every 3 seconds and pausing automatically when the last viewer disconnects.
2. Match state (`seq`, `cycle`, `innings`, legal balls, wickets) persists in PostgreSQL and resumes cleanly when a viewer reconnects or the server restarts.
3. Innings 1 runs up to 20 overs or 10 wickets before switching to innings 2; after innings 2 ends, it pauses ~10 seconds and loops into a new `cycle` without wiping old rows.

## Test Logins

| Role  | Email                  | Password    |
|-------|------------------------|-------------|
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   |
| Admin | `admin@krikbuzz.test`  | `Admin@123` |

# Krikbuzz Live

Real-time cricket match centre with live ball-by-ball updates, over predictions, fan chat, AI commentary, grounded Q&A, innings summaries, offline PWA support, and wicket push alerts.

## Live Demo

- **App (Vercel):** https://frontend-sandy-zeta-affiiuywfj.vercel.app
- **API (Render):** https://krikbuzzlive-n72c.onrender.com
- **Health:** https://krikbuzzlive-n72c.onrender.com/api/health
- **Demo Fan Login:** `fan@krikbuzz.test` / `Fan@123`

> Render's free tier sleeps after 15 minutes of inactivity, so the first request after idle can take ~50–60 seconds.

## Features

- **Live Match & Scoreboard:** Simulated India vs Australia T20 match (`demo`) generating 1 ball every 3 seconds over WebSocket with gap-free reconnect replay.
- **Predictions & Leaderboard:** Pick runs for the next over (`0-5`, `6-10`, `11+`), locked when the over starts and scored automatically when it finishes (`10` exact, `3` adjacent, `0` otherwise).
- **Fan Chat & Moderation:** Live chat with rate limiting (`5` attempts / `10s`), whole-word filter, and AI moderation (`422` for abuse).
- **AI Commentary & Failover:** Batched async ball commentary with PostgreSQL caching and automatic failover between Cloudflare Workers AI and Google Gemini.
- **Ask the Match & Voice:** Answers strictly from PostgreSQL match facts (supports optional browser speech-to-text input and read-aloud replies).
- **Innings Summaries:** Generates and stores 3 grounded highlights when an innings ends (20 overs, all-out, or chase completed).
- **PWA & Wicket Alerts:** Installable offline shell with cached public scorecard, plus opt-in Web Push wicket notifications (VAPID).

## Tech Stack

- **Backend:** Node.js, Express, `ws`, `pg` (no ORM), `bcryptjs`, `jsonwebtoken`, `web-push`, `dotenv`, `cors`
- **Database:** PostgreSQL (Neon)
- **Frontend:** React 18, Vite 5, plain CSS (white background, black text, `#00e676` neon green accents), build-time Service Worker
- **AI:** Cloudflare Workers AI and Google Gemini via native `fetch` + `AbortController`
- **Tests:** Node built-in `node --test`

## Project Structure

```text
backend/
  src/
    index.js           # HTTP server, WebSocket hub, simulator startup
    app.js             # Express app, CORS, routes, error handler
    db.js              # PostgreSQL pool
    middleware/auth.js # JWT auth and role guard
    routes/            # health.js, auth.js, matches.js
    ws/hub.js          # WebSocket fan-out and replay
    services/          # simulator, scorecard, predictions, chat,
                       # moderation, ai, aiQuota, commentary,
                       # commentaryCache, matchFacts, askMatch,
                       # inningsSummary, pushNotifications, providers/
  scripts/             # migrate.js, seed.js, rotate-admin-password.js,
                       # load-test.js, reconnect-test.js, wstest.js
  tests/               # Unit and integration tests

frontend/
  src/
    App.jsx, main.jsx, api.js
    useMatchFeed.js    # WebSocket, reconnect sync, offline fallback
    offlineScorecard.js, push.js, speech.js, useSpeechRecognition.js, useInstallPrompt.js
    components/        # AuthScreen, MatchScreen, Scoreboard, BallFeed,
                       # Predictions, Leaderboard, FanChat, AskMatch,
                       # InningsSummary, WicketAlerts
    styles.css
  public/              # manifest.webmanifest, icons/
  tests/               # PWA, push, and speech tests

docs/
  FINAL_VERIFICATION.md
  LOAD_TEST_REPORT.md
  TECHNICAL_WALKTHROUGH.md
```

## Local Setup

### 1. Backend
```bash
cd backend
npm install
cp .env.example .env
# Fill DATABASE_URL and JWT_SECRET in backend/.env
npm run migrate
npm run seed
npm run dev
```
Runs at `http://localhost:4000`. Run tests with `npm test`.

### 2. Frontend
```bash
cd frontend
npm install
cp .env.example .env
# Set VITE_API_URL=http://localhost:4000 in frontend/.env
npm run dev
```
Runs at `http://localhost:5173`. Build with `npm run build` and test with `npm test`.

## Environment Variables

Copy from `backend/.env.example` and `frontend/.env.example` (never commit `.env` files):

| Area | Names |
|---|---|
| Core | `PORT`, `DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGINS` |
| Simulator | `SIMULATOR_ENABLED`, `SIMULATOR_MODE` (`always-live` default or `viewer-driven`) |
| AI Providers | `AI_ENABLED`, `AI_PROVIDER`, `AI_FALLBACK_ENABLED`, `AI_API_KEY`, `AI_MODEL`, `AI_TIMEOUT_MS`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_COMMENTARY_MODEL`, `CLOUDFLARE_MODERATION_MODEL`, `CLOUDFLARE_ASK_MODEL`, `AI_COMMENTARY_PROVIDERS`, `AI_MODERATION_PROVIDERS`, `AI_ASK_PROVIDERS` |
| AI Quotas & Cache | `AI_DAILY_REQUEST_LIMIT`, `AI_COMMENTARY_DAILY_LIMIT`, `AI_INTERACTIVE_RESERVED_REQUESTS`, `AI_COMMENTARY_BATCH_SIZE`, `AI_COMMENTARY_BATCH_WAIT_MS`, `AI_COMMENTARY_CACHE_MAX_ENTRIES`, `CLOUDFLARE_DAILY_NEURON_LIMIT`, `CLOUDFLARE_COMMENTARY_NEURON_LIMIT`, `CLOUDFLARE_INTERACTIVE_RESERVED_NEURONS` |
| Seeding & Push | `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
| Frontend | `VITE_API_URL` (WebSocket URL is derived automatically) |

## Main API Endpoints

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/api/health` | No | Returns `{"status":"ok"}` (no DB query) |
| `POST` | `/api/auth/signup`, `/api/auth/login` | No | Fan signup (always `role: "fan"`) and JWT login |
| `GET` | `/api/me`, `/api/admin-check` | Yes / Admin | Verify token and role |
| `GET` | `/api/matches` | No | List matches with current scorecard |
| `GET` | `/api/matches/:id/balls` | No | `?last=1..200` or `?since=<seq>` (optional `?limit=1..5000`) |
| `GET` | `/api/matches/:id/scorecard` | No | Current cycle innings 1 & 2 |
| `POST` | `/api/matches/:id/simulate` | Admin | Insert `1..60` simulated balls immediately |
| `POST` | `/api/matches/:id/predictions` | Yes | Submit `{ innings, over, bucket }`; `409` if duplicate/started |
| `GET` | `/api/matches/:id/predictions/mine` | Yes | Your predictions and scores |
| `GET` | `/api/matches/:id/leaderboard` | No | Ranked scores (no emails/hashes) |
| `GET` / `POST` | `/api/matches/:id/chat` | No / Yes | Recent messages / send moderated message (`422` or `503`) |
| `POST` | `/api/matches/:id/ask` | No | Grounded match Q&A (`{ question }` → `{ answer }`) |
| `GET` | `/api/matches/:id/innings-summaries` | No | Stored completed-innings summaries |
| `GET` / `POST` / `DELETE` | `/api/matches/:id/push/*` | Yes | `vapid-public-key`, `status`, `subscribe` |

WebSocket connects at `/ws?matchId=demo&since=<seq>` and sends `hello`, `ball`, `commentary`, `leaderboard`, `chat`, and `innings_summary` JSON messages.

## Quick Verification & Admin Rotation

- **50-client WS load test:** `cd backend && node scripts/load-test.js --url https://krikbuzzlive-n72c.onrender.com --clients 50 --duration 60`
- **Generate VAPID keys (once):** `cd backend && npx web-push generate-vapid-keys`
- **Rotate production admin password:** run `node scripts/rotate-admin-password.js` with production `DATABASE_URL` in your shell, and rotate `JWT_SECRET` in Render to invalidate old tokens.

See [ARCHITECTURE.md](ARCHITECTURE.md), [docs/FINAL_VERIFICATION.md](docs/FINAL_VERIFICATION.md), [docs/LOAD_TEST_REPORT.md](docs/LOAD_TEST_REPORT.md), and [docs/TECHNICAL_WALKTHROUGH.md](docs/TECHNICAL_WALKTHROUGH.md) for details.

## Known Limits

- Single-instance in-memory state (`clientsByMatch`, `ballEvents`, rate limits); Redis is intentionally skipped.
- Render Free sleeps after 15 minutes idle (~60s cold start), and Neon Free caps compute at `100` CU-hours/month, which is lower than 24/7 continuous `3s` writes (~186 CU-hours/month). See `ARCHITECTURE.md` for details.
- Gemini and Cloudflare free tiers have daily caps; when both are exhausted, commentary and Ask fall back locally while chat moderation fails closed (`503`).
- Offline mode caches the public scorecard and last 30 balls only; mutations require internet.

## Test Accounts

| Role | Email | Password | Note |
|---|---|---|---|
| Fan | `fan@krikbuzz.test` | `Fan@123` | Public demo account |
| Admin | `admin@krikbuzz.test` | `Admin@123` | Local / isolated tests only |

## AI Usage Note

Built with assistance from Gemini (Antigravity) for backend/frontend code, tests, docs, and deployment verification, then verified against live Neon PostgreSQL, Render, Vercel, Cloudflare Workers AI, and 50-client WebSocket load tests.

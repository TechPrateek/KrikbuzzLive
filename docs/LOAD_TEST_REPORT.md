# Krikbuzz Live — Production WebSocket Load Test Report (Phase 6C)

- **Test Date (UTC):** 2026-12-24
- **Target Backend:** `https://krikbuzzlive-n72c.onrender.com` (Render Free Tier, PostgreSQL on Neon)
- **Target Frontend:** `https://frontend-sandy-zeta-affiiuywfj.vercel.app` (Vercel)
- **Deployed Backend Commit Tested:** `5374113`
- **Test Script:** `backend/scripts/load-test.js`
- **Machine-Readable Evidence:**
  - `docs/load-test-60s.json` (60s run + reconnects + interactive AI check)
  - `docs/load-test-5m.json` (5-minute sustained stability run + reconnects)

---

## 1. Production Readiness Checks

| Check | Status | Latency | Details |
| --- | --- | --- | --- |
| `GET /api/health` (warm #1) | `200` | `327 ms` | Exact `{"status":"ok"}` *(Render was already awake; free-tier cold starts after ~15m idle take ~60s)* |
| `GET /api/health` (warm #2) | `200` | `290 ms` | Exact `{"status":"ok"}` |
| `GET /api/matches` | `200` | `1336 ms` | `demo` match returned with current scorecard |
| `GET /api/matches/demo/scorecard` | `200` | `2146 ms` | `cycle: 18`, `latestSeq: 4545` |
| `GET /api/matches/demo/balls?last=5` | `200` | `681 ms` | Ascending `4541..4545`; intervals `3000, 3000, 3001, 4060 ms` |
| Vercel Frontend `/` | `200` | `458 ms` | Production HTML + PWA assets served |
| Production `wss://.../ws?matchId=demo` | Open | — | Delivered `hello` + live balls |

---

## 2. 50-Client Load Test Results

### Run A: 60-Second Official Fan-Out + Reconnect + AI Check (`docs/load-test-60s.json`)
- **Command:** `node scripts/load-test.js --url https://krikbuzzlive-n72c.onrender.com --clients 50 --duration 60 --reconnect-clients 5 --reconnect-wait 16 --ai-check --json-out ../docs/load-test-60s.json`
- **Clients Connected:** `50 / 50` (`0` failed connects, `0` unexpected disconnects; avg connect `1093.7 ms`)
- **Live Balls Observed:** `20` (`seq 4621..4640`)
- **Expected / Received Ball Deliveries:** `947 / 947` (**`100%` success**)
- **Missing / Duplicate / Out-of-Order:** `0` missing, `0` duplicates, `0` ordering errors
- **Fan-Out Spread (`max(recv) - min(recv)`):** min `20 ms`, avg **`32.4 ms`**, median `33 ms`, p95 `34 ms`, p99 `44 ms`, max **`44 ms`**
- **Ball-to-Ball Simulator Interval:** min `2999 ms`, avg **`3000.2 ms`**, max `3001 ms`
- **Raw `recv - publishedAtMs`:** min `106 ms`, avg `128.8 ms`, p95 `139 ms`, p99 `142 ms`, max `150 ms` *(Note: Run A estimated `clockOffsetMs = 599.5 ± 728 ms` from pre-TLS `hello` timing before adding post-TLS `ws.ping()` RTT calibration — see Run B below for accurate post-TLS calibration.)*
- **Concurrent Ask & Chat Check:**
  - `POST /api/matches/demo/ask` -> `HTTP 200` (`1263 ms`), `0` ordering disruption to the 50 WS sockets
  - `POST /api/matches/demo/chat` -> `HTTP 503` (`681 ms`, `"Moderation is temporarily unavailable. Please try again shortly."`), confirming `AI_API_KEY` is not active on Render yet

### Run B: 5-Minute (300s) Sustained 50-Client Stability Test (`docs/load-test-5m.json`)
- **Command:** `node scripts/load-test.js --url https://krikbuzzlive-n72c.onrender.com --clients 50 --duration 300 --reconnect-clients 5 --reconnect-wait 16 --json-out ../docs/load-test-5m.json`
- **Clients Connected:** `50 / 50` (`0` failed connects, `0` unexpected disconnects; avg connect `1083.3 ms`)
- **Live Balls Observed:** `100` (`seq 4658..4757`)
- **Expected / Received Ball Deliveries:** `4946 / 4946` (**`100%` success**)
- **Missing / Duplicate / Out-of-Order:** `0` missing, `0` duplicates, `0` ordering errors
- **WebSocket Post-TLS Ping RTT:** min `242 ms`, avg `268.1 ms`, median `266 ms`, p95 `286 ms`, max `326 ms`
- **Clock Offset (`serverMinusClient` via `ping` RTT):** `+3.5 ms` (`± 133 ms` one-way uncertainty bound)
- **End-to-End Delivery Latency (Offset-Adjusted `recv - publishedAtMs + clockOffset`):**
  - **Min:** `113.5 ms`
  - **Average:** **`133.0 ms`**
  - **Median:** `133.5 ms`
  - **P95:** `142.5 ms`
  - **P99:** `146.5 ms`
  - **Max:** **`348.5 ms`** (even with worst-case `+133 ms` clock-offset uncertainty: `481.5 ms < 1000 ms`)
- **Fan-Out Spread (`max(recv) - min(recv)`):** min `17 ms`, avg **`37.1 ms`**, median `29 ms`, p95 `102 ms`, p99 `200 ms`, max **`233 ms`**
- **Ball-to-Ball Simulator Interval:** avg **`3000.3 ms`**, median `3000 ms` (min `1944 ms`, max `4056 ms` on one jittered pair)

---

## 3. Reconnect Replay Verification (Run A & Run B)

During both live 50-client runs:
- Disconnected `5` clients (`idx 0..4`) for `16s` while the remaining `45` clients stayed connected and received `100%` (`45/45`) of balls with `0` gaps.
- Reconnected all `5` clients with `since=<lastSeenSeq>`:
  - Run A (`60s`): replayed `5–7` missed balls + live deliveries (`4625..4634`, `10` total each), `orderedNoGaps: true`, `0` duplicates.
  - Run B (`300s`): replayed `6–8` missed balls + live deliveries (`4662..4671`, `10` total each), `orderedNoGaps: true`, `0` duplicates.
- **Second Reconnect (`clientIdx: 0`, active-ball window):** Disconnected client `0` again for `4.5s`, reconnected across `2` missed deliveries (`4635..4637` in Run A, `4672..4675` in Run B) -> `orderedNoGaps: true`, `0` duplicates.

---

## 4. Overall Status & Known Limitations

- **Realtime 50-Client Fan-Out & Reconnect Status:** **PASS** — `50/50` connections sustained for `5` minutes (`4,946/4,946` messages, `100%` delivery, `0` missing, `0` duplicates, `37.1 ms` avg spread, `133.0 ms` avg offset-adjusted E2E latency, `max 348.5 ms < 1000 ms`).
- **Measurement Limitation:** Without hardware NTP/PTP sync on Render's container, client/server clock offset carries a `±133 ms` (`pingRTT / 2`) uncertainty bound; even adding `+133 ms` to the observed max (`348.5 ms`), delivery remains well under `1000 ms`. Render process CPU/RAM telemetry is not exposed via public endpoints.
- **Production Hosting & AI Blockers:**
  1. **Gemini Free-Tier Daily Quota Exhausted on Render (`limit: 500` RPD):** On commit `39dd070` (`2026-12-24`), Render logs confirmed valid Gemini config (`AI_PROVIDER=gemini`, `AI_MODEL=gemini-3.5-flash-lite`) reaching Google and receiving `429` (`generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite ... Please retry in 17h23m50s`). Because continuous 3s simulation (`BATCH_SIZE=3`) consumes `~9,600` RPD without caching or quotas, Render exhausted the 500 RPD free quota, resulting in `0/9` live AI commentary coverage (`100%` deterministic fallback persisted in Postgres & streamed via WS), `503` on normal & disguised-abuse `POST /chat`, and deterministic fallback answers on `POST /ask`. *(Following the subsequent AI quota optimization update, PostgreSQL daily quota accounting `ai_daily_quota` (`450` RPD = `300` commentary + `150` interactive), persistent reusable commentary caching `ai_commentary_cache`, and viewer-aware background gating avoid wasting background calls when idle, though cached lines are reused prior generations rather than fresh per-ball LLM calls, application counters cannot see external callers on the same Gemini project, and free tier still cannot guarantee continuous fresh AI for every delivery or live moderation while Google's 500 RPD cap is already exhausted.)*
  2. **Render free-tier sleep & Neon `512 MB` DB cap:** Free Render containers sleep after ~15m idle, and 24/7 3s ball generation (`~10–15 MB/day`) approaches Neon's `512 MB` free limit in ~1–1.5 months without always-on hosting and historical pruning or storage upgrade.
  3. **Production Admin Credential Rotation Verified:** `admin@krikbuzz.test` password rotated via `backend/scripts/rotate-admin-password.js`; login attempts with old local credentials now return `401`. (`JWT_SECRET` rotation in Render Environment settings is handled directly by the project owner via dashboard.)

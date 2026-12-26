# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery backend engineered for **50,000+ orders/day**: sub-second nearest-rider dispatch, **zero double assignments**, **strict capacity enforcement**, **write-coalesced geospatial tracking**, **HMAC-SHA256 payment webhooks**, **live SSE ETA streaming**, and **grounded AI support with tool calling**.

Includes an optional official light-theme **Next.js Operations Console** with a real interactive **OpenStreetMap / Leaflet** live city map.

> See [ARCHITECTURE.md](./ARCHITECTURE.md) for Mermaid system & sequence diagrams, full MongoDB data model/indexes, state machine, and engineering trade-offs.

---

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Auth, roles & error format | Complete | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod validation, uniform `{ error: { code, message } }` |
| **M2** Order state machine & idempotency | Complete | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules; `Idempotency-Key` + SHA-256 payload conflict (`409`) |
| **M3** Rider locations & 60s offline | Complete | In-memory cache + 200ms coalesced `bulkWrite` + MongoDB `2dsphere` `$geoNear` + 60s offline reaper expiring offers |
| **M4** Async dispatch & race safety | Complete | Persistent `DispatchJob` queue (never inline), 30s timeout (`410 GONE` late accept), partial unique index + 3-phase atomic CAS |
| **M5** Live tracking & ETA | Complete | `GET /api/orders/:id/track` (SSE), snapshot + live status/location/ETA updates; `GET /api/tracking/live` ops stream |
| **M6** Signed payment webhook | Complete | Raw-body HMAC-SHA256 (`whsec_aiopen_r2_test`), 5m replay guard, constant-time verify, idempotent dedup, payment-before-accept |
| **M7** Grounded AI support | Complete | `POST /api/support/ask` via real tools (`get_order`, `get_order_events`, `get_rider_location`, `classify_delay`) |
| **Test Hooks & `/docs`** | Complete | Exact `POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`, OpenAPI 3.1 at `/docs` |
| **G1** Integration & race tests | Complete | **13/13 Vitest tests passing** (`npm --prefix backend test`) |
| **G2** Load simulator | Complete | `backend/scripts/simulator.ts` (`100` moving riders, `200–300` orders) |
| **Bonus** Batching | Complete | Up to 2 compatible orders/rider (`batchId`, `BATCH` badge in UI) |
| **Bonus** Surge-aware assignment | Complete | Dynamic `1.00x–1.75x` multiplier from demand/supply ratio |
| **Bonus** Rate limiting | Complete | Sliding-window limiter with `X-RateLimit-*` headers & `429 RATE_LIMIT_EXCEEDED` |

---

## Exact API Contract & Test Hooks

Interactive OpenAPI 3.1 docs: **`GET /docs`** (raw spec: **`GET /openapi.json`**).

| Endpoint | Auth | Contract / Purpose |
|---|---|---|
| `GET /health` | Public | Liveness & readiness check |
| `POST /api/eval/actors` | `ENABLE_EVAL_HOOKS=true` | Provisions `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }` |
| `POST /api/auth/register` & `/login` | Public | JWT issuance for `customer`, `restaurant`, `rider`, `admin` |
| `GET /api/auth/me` | Bearer | Current authenticated user |
| `POST /api/orders` | Customer/Admin + `Idempotency-Key` | Idempotent order creation (returns JSON with `id`, `status`, `total`) |
| `GET /api/orders/:id` | Authorized actor | Fetch order details (`id`, `status`, `total`, ETA, history) |
| `POST /api/orders/:id/status` | Role-enforced | Strict state machine transitions |
| `POST /api/riders/:id/location` | Rider/Admin | High-frequency GPS ingestion & live ETA broadcast |
| `GET /api/riders/:id/offers` | Rider/Admin | Returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider/Admin | Atomic 3-phase CAS offer acceptance (`410 GONE` after 30s timeout) |
| `POST /api/riders/:id/offers/:offerId/decline` | Rider/Admin | Declines offer and immediately advances dispatch |
| `GET /api/orders/:id/track` | Authorized actor (Bearer or `?token=`) | SSE stream (`snapshot`, `order.status`, `order.assigned`, `order.location`) |
| `POST /api/payments/webhook` | `X-Signature: t=...,v1=...` | Verifies HMAC-SHA256 on raw bytes, guards replay, processes idempotently |
| `POST /api/support/ask` | Authorized actor | Grounded Q&A + ops `delayClassification` using `get_order`, `get_order_events`, `get_rider_location`, `classify_delay` |
| `GET /api/support/delays` | Admin/Restaurant | Delay reason breakdown across active orders |
| `GET /api/dispatch/metrics` | Authenticated | Surge multiplier, queue depth, pending offers, batching stats |

---

## Local Setup

### Prerequisites
- Node.js `>= 20`
- MongoDB running locally (`127.0.0.1:27017`) or MongoDB Atlas URI

### 1. Backend
```bash
cp .env.example backend/.env
cd backend
npm install
npm run dev
```
- API: `http://localhost:4000`
- Swagger UI: `http://localhost:4000/docs`

### 2. Frontend (Optional Operations Console)
```bash
cd frontend
npm install
npm run dev
```
- Open `http://localhost:3000` (works directly in an incognito window — zero setup or pre-seeded login required).

### 3. Docker Compose
```bash
docker compose up --build
```

---

## Environment Variables (`.env.example`)

| Variable | Default / Example | Purpose |
|---|---|---|
| `PORT` | `4000` | Backend HTTP port |
| `CORS_ORIGIN` | `*` (or frontend URL) | Allowed browser origins for CORS/SSE |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/tomato_live` | MongoDB connection string |
| `JWT_SECRET` | *(set strong random value in prod)* | Signing key for JWT tokens |
| `JWT_EXPIRES_IN` | `24h` | JWT expiry duration |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Required HMAC-SHA256 webhook verification secret |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay protection window (±5 minutes) |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `RIDER_OFFLINE_THRESHOLD_SECONDS` | `60` | Silence duration before marking rider offline |
| `DISPATCH_OFFER_TIMEOUT_SECONDS` | `30` | Offer acceptance window |
| `DISPATCH_RADIUS_KM` / `DISPATCH_MAX_RADIUS_KM` | `8` / `20` | Initial and widened `$geoNear` search radius |
| `OPENAI_API_KEY` | *(optional)* | Enables live OpenAI function-calling in `/api/support/ask`; omits safely to grounded local tool engine |
| `RATE_LIMIT_MAX_REQUESTS` | `3000` | General API sliding-window cap per minute |
| `RATE_LIMIT_LOCATION_MAX_REQUESTS` | `6000` | High-frequency GPS ping cap per minute |
| `NEXT_PUBLIC_API_URL` *(frontend)* | `http://localhost:4000` | Public backend URL used by the Next.js UI |

---

## Test Logins & Actor Provisioning

No hardcoded static passwords are committed to the repo. Test accounts can be created in one request via either:

1. **Automated Eval Hook (`ENABLE_EVAL_HOOKS=true`)** — returns ready-to-use IDs + JWT tokens:
   ```bash
   curl -X POST http://localhost:4000/api/eval/actors \
     -H "Content-Type: application/json" \
     -d '{"riders": 3, "restaurants": 1, "customers": 1, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
   ```
2. **Standard Auth Registration (`POST /api/auth/register`)** — create any role (`customer`, `restaurant`, `rider`, `admin`):
   ```bash
   curl -X POST http://localhost:4000/api/auth/register \
     -H "Content-Type: application/json" \
     -d '{"name":"Demo Admin","email":"admin@demo.local","password":"changeMe123!","role":"admin"}'
   ```
3. **Frontend One-Click Testing (Incognito-ready):**
   Open the live frontend URL → click **`Connect Live Stream`** (auto-provisions an ephemeral admin session) → click **`Dispatch Live Orders`** (watches real riders move across OpenStreetMap, accept offers, update ETAs over SSE, batch orders, and deliver) or **`Test Timeout Wave`** (tests 30s timeouts + grounded AI `OFFER_TIMEOUT_CHURN` classification).

---

## Tests & Load Simulator

```bash
# Typecheck + production build
npm --prefix backend run typecheck && npm --prefix backend run build

# G1: Integration & concurrency race test suite (uses mongodb-memory-server)
npm --prefix backend test

# G2: Load simulator against running backend
RIDERS=100 ORDERS=200 npm --prefix backend run simulate
RIDERS=100 ORDERS=300 npm --prefix backend run simulate
```

Latest verified test output: **`13 / 13` passed** (`M1`–`M7`, exact hooks, double-assignment race, capacity race, post-timeout `410 GONE`, batching, surge scaling, rate limiting `429`).

---

## Deployment Checklist (Works in Incognito)

### Backend (Render Blueprint included: [`render.yaml`](./render.yaml) or Railway)
1. Provision a free MongoDB Atlas cluster (allow network access `0.0.0.0/0` for cloud deployment) and copy its connection string.
2. Deploy `backend/` using `render.yaml` (or Docker `backend/Dockerfile`) with:
   - `MONGODB_URI` = your Atlas URI
   - `JWT_SECRET` = strong generated secret
   - `PAYMENT_WEBHOOK_SECRET` = `whsec_aiopen_r2_test`
   - `ENABLE_EVAL_HOOKS` = `true`
   - `CORS_ORIGIN` = `*` (or your Vercel frontend URL)
3. Verify live endpoints in an incognito window:
   - `https://<backend>/health` → `200 { "status": "ok" }`
   - `https://<backend>/docs` → Swagger UI renders

### Frontend (Vercel — optional)
1. Import repo on Vercel with **Root Directory: `frontend`**.
2. Set environment variables:
   - `NEXT_PUBLIC_API_URL` = `https://<backend>`
   - `PAYMENT_WEBHOOK_SECRET` = `whsec_aiopen_r2_test`
3. Verify live URL opens cleanly in an **incognito window**, connects SSE, and dispatches live orders over the OpenStreetMap map.

---

## AI Usage Log

| Stage | How AI Was Used | Human Review / Verification |
|---|---|---|
| Architecture & Scaffold | Drafted modular TypeScript Express + Mongoose layout, OpenAPI 3.1 schema, and `.env.example` | Enforced strict MongoDB-only stack (`2dsphere` + atomic CAS) with no extraneous dependencies |
| Concurrency & Core Modules (`M1`–`M7`, Bonus) | Generated initial implementations for state machine, HMAC-SHA256 webhook verifier, write-coalesced location store, 3-phase CAS dispatch worker, batching, surge, SSE gateway, and AI support tools | Fixed Express 5 `req.params` types, immediate re-dispatch on offer expiry, removed dummy fallback item/coordinates, raised evaluator rate-limit headroom (`3000/min`), added invalid `order_id` webhook rejection |
| Testing & Simulation (`G1`, `G2`) | Scaffolded Vitest + `mongodb-memory-server` race suite and 100-rider load simulator | Verified `13/13` tests passing and live simulator runs (`0` double assignments, `0` capacity violations); fixed simulator filtering for pre-existing orphaned DB orders |
| Operations Console UI | Designed light official theme, Leaflet map component, and live SSE wiring | Visually inspected in headless browser; caught and replaced CARTO `"API KEY REQUIRED"` tiles with keyless OpenStreetMap tiles, fixed 5-column KPI desktop wrapping, and filtered stale offline rider markers |
| Docs | Drafted `README.md`, `ARCHITECTURE.md`, and `render.yaml` | Verified every endpoint name, tool name, and env flag against the problem statement and scanned full git history for leaked secrets |

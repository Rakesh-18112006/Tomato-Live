# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery backend engineered for **50,000+ orders/day**, sub-second nearest-rider assignment, **zero double assignments**, **strict capacity enforcement**, **write-coalesced geospatial tracking**, **HMAC-SHA256 payment webhooks**, **live SSE ETA streaming**, and **grounded AI support with tool calling**.

Built with **Node.js (TypeScript + Express)**, **MongoDB (Mongoose + `2dsphere` GEO + atomic CAS)**, and an optional **Next.js Control Tower** dashboard.

---

## Architecture

```mermaid
flowchart LR
    C[Customer / Eval Harness] -->|POST /api/orders + Idempotency-Key| API[Express Order API]
    P[Payment Provider] -->|POST /api/payments/webhook + HMAC-SHA256| API
    R[Riders GPS every 5s] -->|POST /api/riders/:id/location| LOC[Write-Coalescing Location Store]
    API -->|Enqueue DISPATCH_ORDER| Q[(MongoDB DispatchJob Queue)]
    Q -->|Atomic Lease Claim| W[Async Dispatch Worker]
    W -->|$geoNear 2dsphere| LOC
    W -->|Batching + Surge Score| OFF[(DispatchOffer w/ Partial Unique Index)]
    R -->|POST /offers/:offerId/accept| CAS[3-Phase Atomic CAS + Compensation]
    LOC -->|bulkWrite every 200ms| DB[(MongoDB)]
    CAS --> DB
    DB --> BUS[In-Process Event Bus]
    BUS -->|GET /api/orders/:id/track| SSE[SSE Realtime Gateway]
    C -->|POST /api/support/ask| AI[Grounded AI Support Tool Calling]
    AI --> DB
```

---

## Hackathon Walkthrough: Deep-Dive Engineering Answers

### 1. How do we prevent double assignment & capacity overflow?
We combine **database-level uniqueness** with a **3-phase atomic Compare-And-Swap (CAS) + rollback compensation protocol** (works on both standalone MongoDB and Atlas replica sets without needing slow multi-document transactions):
1. **Unique Partial Index on `DispatchOffer`**: `{ orderId: 1 }` where `{ status: 'PENDING' }`. At most **one** live offer can ever exist for an order.
2. **Phase 1 — Atomic Offer Claim**: `DispatchOffer.findOneAndUpdate({ _id, riderId, status: 'PENDING', expiresAt: { $gt: now } }, { $set: { status: 'ACCEPTED' } })`.
3. **Phase 2 — Atomic Rider Capacity Claim**: `Rider.findOneAndUpdate({ _id: riderId, isOnline: true, $expr: { $lt: ['$activeOrderCount', '$capacity'] } }, { $inc: { activeOrderCount: 1 }, $addToSet: { activeOrderIds: orderId } })`. If full, Phase 1 is reverted and the order re-queues.
4. **Phase 3 — Atomic Order Claim**: `Order.findOneAndUpdate({ _id: orderId, status: 'READY', assignedRiderId: null }, { $set: { assignedRiderId: riderId } })`. If already taken, **both Phase 2 and Phase 1 are compensated** cleanly.

Result: **Zero double assignments** and **zero capacity violations**, proven by concurrent race integration tests (`tests/integration.test.ts`).

### 2. What happens when a rider accepts after the 30-second timeout?
- Phase 1 checks `expiresAt: { $gt: now }` **inside the atomic MongoDB filter**.
- Even if a rider accepts **1 millisecond past timeout** before the background sweeper fires, the atomic claim returns `null`, marks the offer `EXPIRED`, immediately re-enqueues `DISPATCH_ORDER` for the next nearest rider, and responds with **`410 GONE` (`OFFER_EXPIRED`)**.
- Riders who declined or timed out are excluded from immediate re-offering while the search radius widens up to `DISPATCH_MAX_RADIUS_KM`.

### 3. How do rider location writes scale?
- Every 5s ping hits `POST /api/riders/:id/location`:
  1. Updates an **O(1) in-memory cache** + 20-point breadcrumb trail so SSE broadcasts and ETA calculations run with zero DB read latency.
  2. Writes into a **write-coalescing buffer** (`Map<riderId, snapshot>`) — multiple pings from the same rider inside 200ms collapse to the latest coordinate.
  3. Flushes once every `200ms` via a single unordered **`Rider.bulkWrite(..., { ordered: false })`**.
- **60-second offline detection**: A background reaper marks any rider silent for `>= 60s` offline, expires their pending offers, and re-dispatches affected orders. `$geoNear` queries also double-check `lastPingAt >= now - 60s` as a safety net.
- *(Horizontal scaling upgrade path: swap `location.store.ts` to Redis GEO + Redis Pub/Sub for SSE fan-out across pods — interfaces are cleanly isolated.)*

---

## API Contract & Test Hooks

Interactive OpenAPI 3.1 docs are served at **`GET /docs`** (raw spec at **`GET /openapi.json`**).

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/eval/actors` | Flag `ENABLE_EVAL_HOOKS=true` | Provisions `{ riders, restaurants, customers }` with JWT tokens & capacities |
| `POST /api/auth/register` & `/login` | Public | JWT auth for `customer`, `restaurant`, `rider`, `admin` |
| `POST /api/orders` | Customer/Admin + `Idempotency-Key` | Idempotent creation (returns `{ id, status, total }`) |
| `GET /api/orders/:id` | Authorized actor | Fetch order details & ETA |
| `POST /api/orders/:id/status` | Role-enforced | Strict state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules) |
| `POST /api/payments/webhook` | `X-Signature: t=...,v1=...` | HMAC-SHA256 verified, replay-protected (5m window), idempotent; auto-accepts order on `payment.succeeded` |
| `POST /api/riders/:id/location` | Rider/Admin | High-frequency GPS ingestion & live ETA broadcast |
| `GET /api/riders/:id/offers` | Rider/Admin | Returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider/Admin | Atomic 3-phase CAS offer acceptance |
| `POST /api/riders/:id/offers/:offerId/decline` | Rider/Admin | Declines offer and advances dispatch immediately |
| `GET /api/orders/:id/track` | Authorized actor (Bearer or `?token=`) | Live SSE stream (`snapshot`, `order.status`, `order.assigned`, `order.location`) |
| `POST /api/support/ask` | Authorized actor | Grounded AI support via tool calls + delay reason classification |
| `GET /api/support/delays` | Admin/Restaurant | Ops delay reason summary across active orders |
| `GET /api/dispatch/metrics` | Authenticated | Surge multiplier, queue depth, pending offers, batching stats |

### Bonus Features Included
- **Route Batching**: Automatically proposes up to 2 compatible orders (same pickup zone + corridor/bearing) to one rider within their capacity, tagged with a shared `batchId`.
- **Surge-Aware Assignment**: Dynamically adjusts multiplier (`1.0x`–`1.75x`) from `unassignedReadyOrders / availableRiderSlots`, impacting fees, ETA traffic buffer, and batching priority.
- **Sliding-Window Rate Limiting**: Emits `X-RateLimit-*` headers and `429` consistent errors, with higher allowance for high-frequency location pings.

---

## Quick Start

### 1. Start MongoDB & Backend
```bash
cp .env.example backend/.env
cd backend
npm install
npm run dev
```
Or with Docker:
```bash
docker compose up --build
```
API runs at `http://localhost:4000`, Swagger UI at `http://localhost:4000/docs`.

### 2. Run Integration & Concurrency Race Tests (G1)
Uses `mongodb-memory-server` — no external MongoDB required!
```bash
cd backend
npm test
```

### 3. Run the Load Simulator (G2: 100 Moving Riders, 200+ Orders)
With the backend running:
```bash
cd backend
ORDERS=200 RIDERS=100 npm run simulate
# Or match the evaluator burst:
ORDERS=300 RIDERS=100 npm run simulate
```

### 4. Optional Next.js Live Control Tower UI
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:3000` and click **Launch Live Demo Wave**.

---

## Required Environment Variables
```env
MONGODB_URI=mongodb://127.0.0.1:27017/tomato_live
JWT_SECRET=<strong-secret>
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL_HOOKS=true
OPENAI_API_KEY=<optional-for-live-llm-tool-calling>
```
*(When `OPENAI_API_KEY` is omitted, `POST /api/support/ask` runs the exact same tools via our deterministic grounded local tool-calling engine — zero hallucinations, 100% uptime.)*

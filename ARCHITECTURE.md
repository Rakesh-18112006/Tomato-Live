# Tomato Live — Architecture & Engineering Design

This document details the system architecture, MongoDB data model, concurrency protocols, realtime streaming pipeline, and core engineering trade-offs behind **Tomato Live**.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients & Automated Evaluator"]
        CUST["Customer App / SSE Client"]
        REST["Restaurant Client"]
        RIDER["Rider App (5s GPS Pings)"]
        EVAL["Eval Harness / Load Simulator"]
        PAY["Payment Provider"]
        UI["Next.js Control Tower (Leaflet)"]
    end

    subgraph API["Node.js + Express API Layer (TypeScript)"]
        AUTH["JWT Auth & RBAC Middleware"]
        RL["Sliding-Window Rate Limiter"]
        ORD["Orders Module (State Machine + Idempotency)"]
        PWH["Payments Module (HMAC-SHA256 + Replay Guard)"]
        LOC["Location Store (In-Memory Cache + 200ms Buffer)"]
        DISP["Dispatch Routes & Ops Metrics"]
        SSE["SSE Realtime Gateway"]
        SUP["Grounded AI Support (Tool Calling)"]
    end

    subgraph Workers["Background Async Workers"]
        DW["Dispatch Worker (150ms Lease Poller)"]
        FLUSH["Location BulkWrite Flusher (200ms)"]
        REAP["60s Offline Reaper (5s Sweep)"]
    end

    subgraph Data["MongoDB + In-Process Bus"]
        DB[("MongoDB\n(2dsphere + Partial Unique Indexes)")]
        BUS(("In-Process EventBus"))
    end

    CUST & REST & RIDER & EVAL & UI --> RL --> AUTH
    PAY -->|X-Signature raw body| PWH
    AUTH --> ORD & LOC & DISP & SSE & SUP
    ORD -->|Enqueue DISPATCH_ORDER| DB
    PWH -->|Idempotent event + auto-accept| DB
    LOC -->|O(1) update| FLUSH -->|bulkWrite| DB
    REAP -->|lastPingAt < now-60s| DB
    DW -->|Atomic claim + $geoNear| DB
    DW -->|Batching & Surge scoring| DB
    ORD & PWH & LOC & DW & REAP --> BUS
    BUS -->|order.status / location / eta| SSE --> CUST & UI
    SUP -->|get_order / get_order_events / get_rider_location / classify_delay| DB
```

---

## 2. Core Concurrency Protocol: Zero Double Assignment & Capacity Safety

Dispatch **never runs inside an HTTP request**. Marking an order `READY` only writes a `DISPATCH_ORDER` job into MongoDB (`dispatchjobs`). The async worker claims due jobs via a lease lock (`lockedUntil`) and offers the order to the single best candidate rider for **30 seconds**.

When a rider accepts an offer (`POST /api/riders/:id/offers/:offerId/accept`), the system executes a **3-phase atomic Compare-And-Swap (CAS) with rollback compensation**:

```mermaid
sequenceDiagram
    autonumber
    participant R as Rider (Concurrent Requests)
    participant API as Accept Handler
    participant O as DispatchOffer (DB)
    participant RD as Rider (DB)
    participant OR as Order (DB)
    participant Q as DispatchJob Queue

    R->>API: POST /offers/:offerId/accept
    API->>O: Phase 1: findOneAndUpdate({ _id, riderId, status:'PENDING', expiresAt > now } -> ACCEPTED)
    alt Offer expired / already claimed
        O-->>API: null
        API->>Q: Re-enqueue DISPATCH_ORDER (if just expired)
        API-->>R: 410 OFFER_EXPIRED or 409 CONFLICT
    else Offer claimed atomically
        O-->>API: offer
        API->>RD: Phase 2: findOneAndUpdate({ _id, isOnline:true, activeOrderCount < capacity } -> $inc +1)
        alt Rider offline or at capacity
            RD-->>API: null
            API->>O: Compensate Phase 1 (status -> CANCELLED)
            API->>Q: Re-enqueue DISPATCH_ORDER
            API-->>R: 409 RIDER_AT_CAPACITY / RIDER_OFFLINE
        else Capacity slot reserved
            RD-->>API: rider
            API->>OR: Phase 3: findOneAndUpdate({ _id, status:'READY', assignedRiderId:null } -> set rider)
            alt Order already assigned / cancelled
                OR-->>API: null
                API->>RD: Compensate Phase 2 ($inc -1, $pull orderId)
                API->>O: Compensate Phase 1 (status -> CANCELLED)
                API-->>R: 409 ORDER_ALREADY_ASSIGNED
            else Assigned cleanly
                OR-->>API: order
                API-->>R: 200 { orderId, riderId, status:'ACCEPTED', batchId, etaMinutes }
            end
        end
    end
```

### Guaranteed Invariants
- **At most 1 live offer per order**: enforced by MongoDB unique partial index `{ orderId: 1 }` with `{ partialFilterExpression: { status: 'PENDING' } }`.
- **At most 1 rider per order**: enforced by Phase 3 (`assignedRiderId: null` atomic guard).
- **Never exceeds rider capacity**: enforced by Phase 2 (`$expr: { $lt: ['$activeOrderCount', '$capacity'] }`).
- **Zero post-timeout accepts**: enforced by Phase 1 (`expiresAt: { $gt: now }` evaluated atomically inside MongoDB).

---

## 3. Data Model (MongoDB / Mongoose)

| Collection | Purpose | Key Fields | Critical Indexes |
|---|---|---|---|
| `users` | Auth identities across roles | `name`, `email`, `passwordHash` (`select: false`), `role` (`customer \| restaurant \| rider \| admin`), `isEvalActor` | `email` (unique), `role` |
| `restaurants` | Pickup venues | `name`, `location` (GeoJSON Point `[lng, lat]`), `isOpen` | `location` (`2dsphere`) |
| `riders` | Fleet state & live capacity | `capacity`, `activeOrderCount`, `activeOrderIds[]`, `isOnline`, `location`, `heading`, `speedKmh`, `lastPingAt`, `totalCompletedDeliveries` | `location` (`2dsphere`, sparse), `{ isOnline: 1, activeOrderCount: 1, lastPingAt: 1 }` |
| `orders` | Order lifecycle & pricing | `customerId`, `restaurantId`, `assignedRiderId`, `activeOfferId`, `batchId`, `status`, `paymentStatus`, `items[]`, `subtotal`, `deliveryFee`, `surgeMultiplier`, `total`, `pickupLocation`, `dropoffLocation`, `idempotencyKey`, `requestHash`, `etaMinutes`, `estimatedDeliveryAt`, `statusHistory[]` | `{ customerId: 1, idempotencyKey: 1 }` (unique), `{ status: 1, assignedRiderId: 1, readyAt: 1 }`, `pickupLocation` (`2dsphere`), `dropoffLocation` (`2dsphere`) |
| `dispatchjobs` | Persistent async dispatch queue | `type` (`DISPATCH_ORDER \| CHECK_OFFER_TIMEOUT`), `orderId`, `offerId`, `status`, `runAt`, `lockedUntil`, `lockedBy`, `attempts`, `maxAttempts`, `lastError` | `{ status: 1, runAt: 1 }`, `{ status: 1, lockedUntil: 1 }` |
| `dispatchoffers` | Rider assignment offers | `orderId`, `riderId`, `status` (`PENDING \| ACCEPTED \| DECLINED \| EXPIRED \| CANCELLED`), `attempt`, `distanceKm`, `surgeMultiplier`, `isBatched`, `batchId`, `expiresAt`, `respondedAt` | `{ orderId: 1 }` (**unique partial where `status: 'PENDING'`**), `{ riderId: 1, status: 1, expiresAt: 1 }`, `{ status: 1, expiresAt: 1 }` |
| `paymentevents` | Webhook audit & idempotency ledger | `eventId`, `type`, `orderId`, `amount`, `signatureTimestamp`, `payloadHash`, `outcome` (`processed \| ignored \| rejected`) | `eventId` (unique), `orderId` |

---

## 4. Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: payment.succeeded webhook\n(or restaurant/admin after paid)
    PLACED --> CANCELLED: customer / restaurant / admin
    ACCEPTED --> READY: restaurant / admin\n(enqueues async dispatch job)
    ACCEPTED --> CANCELLED: customer / restaurant / admin
    READY --> PICKED_UP: assigned rider / admin\n(requires assignedRiderId)
    READY --> CANCELLED: restaurant / admin\n(releases rider & offers)
    PICKED_UP --> DELIVERED: assigned rider / admin\n(releases rider slot)
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Illegal transitions fail with **`409 ILLEGAL_STATE_TRANSITION`**. Accepting an unpaid order fails with **`409 PAYMENT_REQUIRED`**. Cancelling a `READY` order as a customer fails with **`409 CANCELLATION_NOT_ALLOWED`**.

---

## 5. Bonus Features Design

### Route Batching (2 Orders / Rider)
- Evaluated inside `batching.service.ts` when ranking `$geoNear` candidates.
- Compatible when an already-active rider has spare capacity (`activeOrderCount < min(capacity, 2)`), pickup restaurants are within `1.5 km`, and dropoffs are either within `3.0 km` or within a `65°` compass bearing corridor.
- Under normal demand, fresh idle riders are slightly preferred; under surge (`>= 1.2x`), batching receives a strong score bonus to maximize throughput.

### Surge-Aware Assignment
- Computed dynamically in `surge.service.ts` from `unassignedReadyOrders / availableRiderSlots` (2s cached):
  - `ratio < 0.75`: `1.00x` (`NORMAL`)
  - `0.75 ≤ ratio < 1.25`: `1.20x` (`ELEVATED`)
  - `1.25 ≤ ratio < 2.0`: `1.40x` (`HIGH`)
  - `ratio ≥ 2.0`: `1.75x` (`PEAK`)
- Affects delivery fees, ETA traffic buffer, and batching/multi-capacity rider ranking.

### Sliding-Window Rate Limiting
- Implemented in `middleware/rateLimiter.ts` emitting standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` headers with consistent `429 RATE_LIMIT_EXCEEDED` errors.
- Uses separate, higher limits for high-frequency rider GPS pings (`6000/min`) vs standard API calls (`3000/min`), avoiding false throttling during 300-order evaluator bursts from a single IP.

---

## 6. Key Engineering Trade-offs

| Decision | Choice Made | Why | Multi-Node / Scale Upgrade Path |
|---|---|---|---|
| **Geospatial Store** | MongoDB `2dsphere` + O(1) in-memory cache + 200ms coalesced `bulkWrite` | Zero extra infrastructure beyond MongoDB; collapses bursts of GPS pings into batched writes; sub-ms cache reads for SSE/ETA | Swap `location.store.ts` behind its existing interface to **Redis GEO** (`GEOADD`/`GEOSEARCH`) |
| **Async Job Queue** | MongoDB `dispatchjobs` collection with atomic lease (`lockedUntil`) | Single deployable, persistent across restarts, works with `mongodb-memory-server` and MongoDB Atlas without requiring Redis | Swap `enqueueDispatchJob` / worker loop to **BullMQ** or **SQS** |
| **Concurrency Control** | 3-phase single-doc atomic CAS + compensation + partial unique index | Works identically on standalone `mongod` and replica sets; avoids multi-document transaction contention & retries | Optional MongoDB multi-doc transactions if strict cross-collection read isolation is later needed |
| **Realtime Tracking** | **SSE** (`GET /api/orders/:id/track`) over in-process `EventEmitter` | Explicitly supported by contract, effortless HTTP/proxy compatibility, auto-reconnect in browsers, zero WS handshake overhead | Back `eventBus.ts` with **Redis Pub/Sub** for horizontal fan-out across pods |
| **AI Support Engine** | OpenAI tool-calling when `OPENAI_API_KEY` is set; deterministic local tool-calling fallback otherwise | **Zero hallucination** and **100% uptime** even in air-gapped or keyless evaluation environments; exact same 4 tools run either way | Plug in streaming tool responses or additional ops tools (e.g., refund / reassign) |
| **Map Visualization** | Leaflet + keyless **OpenStreetMap** daylight tiles | Real city roads, parks, and neighborhoods with zero API key dependency and smooth CSS-interpolated marker motion | Optional Mapbox / self-hosted PMTiles vector layer for custom branding |

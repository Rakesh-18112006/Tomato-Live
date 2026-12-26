import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import {
  clearLocationCaches,
  flushLocationBuffer,
  markStaleRidersOffline,
} from '../src/modules/riders/location.store.js';
import {
  acceptDispatchOffer,
  processDispatchQueueTick,
} from '../src/modules/dispatch/dispatch.worker.js';
import { DispatchOffer } from '../src/modules/dispatch/dispatchOffer.model.js';
import { DispatchJob } from '../src/modules/dispatch/dispatchJob.model.js';
import { computeSurgeSnapshot } from '../src/modules/dispatch/surge.service.js';
import { createRateLimiter } from '../src/middleware/rateLimiter.js';
import express from 'express';
import { Order } from '../src/modules/orders/order.model.js';
import { Rider } from '../src/modules/riders/rider.model.js';
import { User } from '../src/modules/auth/user.model.js';
import { Restaurant } from '../src/modules/eval/restaurant.model.js';
import { PaymentEvent } from '../src/modules/payments/paymentEvent.model.js';

let mongod: MongoMemoryServer;
let app: ReturnType<typeof createApp>;

function signWebhook(body: string, opts: { secret?: string; timestamp?: number } = {}) {
  const t = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = opts.secret ?? env.PAYMENT_WEBHOOK_SECRET;
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function provisionActors(counts = { riders: 3, restaurants: 1, customers: 1, capacity: 2 }) {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({
      riders: counts.riders,
      restaurants: counts.restaurants,
      customers: counts.customers,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: counts.capacity,
    });
  expect(res.status).toBe(201);
  return res.body as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}

async function createAndPayOrder(
  customerToken: string,
  restaurantId: string,
  idemKey: string,
  dropoff = { lat: 12.98, lng: 77.6 },
) {
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', idemKey)
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Margherita Pizza', quantity: 1, price: 250 }],
      dropoff,
    });
  expect([200, 201]).toContain(createRes.status);

  const order = createRes.body;
  const webhookPayload = JSON.stringify({
    id: `evt_${idemKey}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });

  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhook(webhookPayload))
    .send(webhookPayload);

  expect(payRes.status).toBe(200);
  expect(payRes.body.orderStatus).toBe('ACCEPTED');
  return order;
}

beforeAll(async () => {
  const systemMongod = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'].find(
    (p) => fs.existsSync(p),
  );
  mongod = await MongoMemoryServer.create(
    systemMongod ? { binary: { systemBinary: systemMongod } } : {},
  );
  await connectDB(mongod.getUri());
  app = createApp();
  // Ensure unique partial indexes are built before race tests
  await Promise.all([
    Order.init(),
    Rider.init(),
    User.init(),
    Restaurant.init(),
    DispatchOffer.init(),
    DispatchJob.init(),
    PaymentEvent.init(),
  ]);
});

afterAll(async () => {
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  clearLocationCaches();
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
});

describe('M1: Auth, Roles, Validation & Eval Actors Hook', () => {
  it('provisions eval actors matching the exact required contract', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 4,
        restaurants: 2,
        customers: 3,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(4);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(3);
    expect(res.body.riders[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 2,
    });
    expect(res.body.restaurants[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
    });
    expect(res.body.customers[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
    });
  });

  it('registers, logs in, and rejects unauthorized or wrong-role requests with consistent error format', async () => {
    const reg = await request(app).post('/api/auth/register').send({
      name: 'Alice',
      email: 'alice@example.com',
      password: 'password123',
      role: 'customer',
    });
    expect(reg.status).toBe(201);
    expect(reg.body.token).toBeTruthy();

    const unauth = await request(app).get('/api/orders');
    expect(unauth.status).toBe(401);
    expect(unauth.body.error).toMatchObject({ code: 'UNAUTHORIZED', message: expect.any(String) });

    const forbidden = await request(app)
      .get('/api/riders')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
  });
});

describe('M2: Order State Machine & Idempotency', () => {
  it('enforces idempotent creation even under concurrent duplicate requests and rejects payload conflicts', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const payload = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ name: 'Biryani', quantity: 2, price: 220 }],
      dropoff: { lat: 12.978, lng: 77.601 },
    };

    const [r1, r2, r3] = await Promise.all([
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .set('Idempotency-Key', 'idem-race-1')
        .send(payload),
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .set('Idempotency-Key', 'idem-race-1')
        .send(payload),
      request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .set('Idempotency-Key', 'idem-race-1')
        .send(payload),
    ]);

    const ids = new Set([r1.body.id, r2.body.id, r3.body.id]);
    expect(ids.size).toBe(1);
    expect(await Order.countDocuments()).toBe(1);

    // Same key with different payload -> 409 conflict
    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', 'idem-race-1')
      .send({ ...payload, items: [{ name: 'Different Item', quantity: 1, price: 999 }] });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('rejects illegal transitions and blocks accepting unpaid orders', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', 'unpaid-1')
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', quantity: 1, price: 120 }],
        dropoff: { lat: 12.975, lng: 77.6 },
      });
    const orderId = createRes.body.id;

    // Cannot skip straight from PLACED -> READY
    const illegalSkip = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'READY' });
    expect(illegalSkip.status).toBe(409);
    expect(illegalSkip.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Cannot accept before payment succeeds (M6 invariant)
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');
  });
});

describe('M6: Signed Payment Webhook Verification & Replay Guard', () => {
  it('accepts valid signed webhook, rejects forged/expired webhooks, and deduplicates replays', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', 'pay-test-1')
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Paneer Tikka', quantity: 1, price: 300 }],
        dropoff: { lat: 12.975, lng: 77.6 },
      });
    const order = createRes.body;

    const body = JSON.stringify({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    // Forged signature -> 401
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body, { secret: 'wrong_secret' }))
      .send(body);
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    // Stale/replayed timestamp (>5 min old) -> 401
    const stale = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body, { timestamp: Math.floor(Date.now() / 1000) - 600 }))
      .send(body);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');

    // Valid webhook -> 200 & order moves to ACCEPTED
    const ok = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body))
      .send(body);
    expect(ok.status).toBe(200);
    expect(ok.body.duplicate).toBe(false);
    expect(ok.body.orderStatus).toBe('ACCEPTED');

    // Duplicate event ID -> idempotent 200 with duplicate: true
    const dup = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body))
      .send(body);
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
  });
});

describe('M3: High-Frequency Rider Locations & 60s Offline Detection', () => {
  it('coalesces high-frequency pings and marks riders offline after 60s silence', async () => {
    const actors = await provisionActors({ riders: 2, restaurants: 1, customers: 1, capacity: 2 });
    const [r1, r2] = actors.riders;

    // Rapid pings from r1
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.971, lng: 77.594, speedKmh: 25 });
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.972, lng: 77.595, speedKmh: 28 });

    await flushLocationBuffer();

    const updatedR1 = await Rider.findById(r1.id).lean();
    expect(updatedR1!.isOnline).toBe(true);
    expect(updatedR1!.location!.coordinates).toEqual([77.595, 12.972]);

    // Simulate r2 silent for 75 seconds
    await Rider.updateOne(
      { _id: r2.id },
      { $set: { lastPingAt: new Date(Date.now() - 75_000) } },
    );

    const offlineIds = await markStaleRidersOffline(60);
    expect(offlineIds).toContain(r2.id);
    expect(offlineIds).not.toContain(r1.id);

    const afterR2 = await Rider.findById(r2.id).lean();
    expect(afterR2!.isOnline).toBe(false);
  });
});

describe('M4 & G1: Async Dispatch Queue, Race Safety, Capacity & Timeout', () => {
  it('dispatches via queue, prevents double assignment under parallel accepts, and handles post-timeout accept', async () => {
    const actors = await provisionActors({ riders: 2, restaurants: 1, customers: 1, capacity: 1 });
    const [r1, r2] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restaurant = await Restaurant.findById(rest.id).lean();
    const [rLng, rLat] = restaurant!.location.coordinates;

    // Place r1 closer than r2
    await Rider.updateOne(
      { _id: r1.id },
      { $set: { location: { type: 'Point', coordinates: [rLng + 0.001, rLat + 0.001] }, lastPingAt: new Date() } },
    );
    await Rider.updateOne(
      { _id: r2.id },
      { $set: { location: { type: 'Point', coordinates: [rLng + 0.015, rLat + 0.015] }, lastPingAt: new Date() } },
    );

    const order = await createAndPayOrder(cust.token, rest.id, 'dispatch-1');

    // Mark READY -> enqueues job, MUST NOT assign inline
    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.assignedRiderId).toBeNull();
    expect(await DispatchJob.countDocuments({ status: 'QUEUED', type: 'DISPATCH_ORDER' })).toBe(1);

    // Run async worker tick -> offers to nearest rider (r1)
    await processDispatchQueueTick();

    const r1Offers = await request(app)
      .get(`/api/riders/${r1.id}/offers`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(r1Offers.status).toBe(200);
    expect(r1Offers.body.offers).toHaveLength(1);
    const firstOffer = r1Offers.body.offers[0];
    expect(firstOffer).toMatchObject({ offer_id: expect.any(String), order_id: order.id });

    // Simulate 30s timeout expiration -> late accept by r1 MUST fail with 410 GONE!
    await DispatchOffer.updateOne(
      { _id: firstOffer.offer_id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );

    const lateAccept = await request(app)
      .post(`/api/riders/${r1.id}/offers/${firstOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(lateAccept.status).toBe(410);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Next worker tick moves offer to next nearest rider (r2)
    await processDispatchQueueTick();

    const r2Offers = await request(app)
      .get(`/api/riders/${r2.id}/offers`)
      .set('Authorization', `Bearer ${r2.token}`);
    expect(r2Offers.body.offers).toHaveLength(1);
    const secondOffer = r2Offers.body.offers[0];

    // Race test: fire 5 parallel accept requests for the same offer -> EXACTLY 1 succeeds!
    const raceResults = await Promise.allSettled(
      Array.from({ length: 5 }, () => acceptDispatchOffer(r2.id, secondOffer.offer_id)),
    );
    const successes = raceResults.filter((r) => r.status === 'fulfilled');
    expect(successes).toHaveLength(1);

    const finalOrder = await Order.findById(order.id).lean();
    const finalR2 = await Rider.findById(r2.id).lean();
    expect(finalOrder!.assignedRiderId!.toString()).toBe(r2.id);
    expect(finalR2!.activeOrderCount).toBe(1);
  });

  it('never exceeds rider capacity under concurrent accepts on two different orders', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 1 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const o1 = await createAndPayOrder(cust.token, rest.id, 'cap-1');
    const o2 = await createAndPayOrder(cust.token, rest.id, 'cap-2');

    // Manually create two valid pending offers for the same capacity-1 rider
    const exp = new Date(Date.now() + 30_000);
    const [off1, off2] = await Promise.all([
      DispatchOffer.create({ orderId: o1.id, riderId: rider.id, status: 'PENDING', expiresAt: exp }),
      DispatchOffer.create({ orderId: o2.id, riderId: rider.id, status: 'PENDING', expiresAt: exp }),
    ]);
    await Promise.all([
      Order.updateOne({ _id: o1.id }, { $set: { status: 'READY', activeOfferId: off1._id } }),
      Order.updateOne({ _id: o2.id }, { $set: { status: 'READY', activeOfferId: off2._id } }),
    ]);

    const race = await Promise.allSettled([
      acceptDispatchOffer(rider.id, off1._id.toString()),
      acceptDispatchOffer(rider.id, off2._id.toString()),
    ]);

    const winners = race.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);

    const riderAfter = await Rider.findById(rider.id).lean();
    expect(riderAfter!.activeOrderCount).toBe(1);
    expect(riderAfter!.activeOrderIds).toHaveLength(1);
  });

  it('batches 2 orders on one compatible route to one rider with capacity 2 (BONUS)', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const o1 = await createAndPayOrder(cust.token, rest.id, 'batch-1', { lat: 12.98, lng: 77.6 });
    const o2 = await createAndPayOrder(cust.token, rest.id, 'batch-2', { lat: 12.981, lng: 77.602 });

    await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await processDispatchQueueTick();

    const firstOffers = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${firstOffers.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    // Now mark second order READY — same rider still has 1 free slot & similar dropoff corridor
    await request(app)
      .post(`/api/orders/${o2.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await processDispatchQueueTick();

    const secondOffers = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(secondOffers.body.offers).toHaveLength(1);
    expect(secondOffers.body.offers[0].is_batched).toBe(true);
    expect(secondOffers.body.offers[0].batch_id).toBeTruthy();
  });
});

describe('M5: Realtime SSE Tracking & ETA', () => {
  it('streams initial snapshot and live location/ETA updates over SSE', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = await createAndPayOrder(cust.token, rest.id, 'sse-1');
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await processDispatchQueueTick();

    const offers = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;

    const received = await new Promise<string>((resolve, reject) => {
      const chunks: string[] = [];
      let triggerSent = false;
      const req = http.get(
        `http://127.0.0.1:${port}/api/orders/${order.id}/track?token=${cust.token}`,
        (res) => {
          expect(res.headers['content-type']).toContain('text/event-stream');
          res.on('data', async (chunk) => {
            chunks.push(chunk.toString());
            const combined = chunks.join('');
            if (combined.includes('event: snapshot') && !triggerSent) {
              triggerSent = true;
              await request(app)
                .post(`/api/riders/${rider.id}/location`)
                .set('Authorization', `Bearer ${rider.token}`)
                .send({ lat: 12.975, lng: 77.598, speedKmh: 26 });
            }
            if (combined.includes('event: order.location')) {
              req.destroy();
              resolve(combined);
            }
          });
        },
      );
      req.on('error', reject);
      setTimeout(() => {
        req.destroy();
        reject(new Error('Timed out waiting for SSE order.location event'));
      }, 5000);
    });

    server.close();
    expect(received).toContain('event: snapshot');
    expect(received).toContain('event: order.location');
    expect(received).toContain('etaMinutes');
  });
});

describe('M7: Grounded AI Support & Delay Classification', () => {
  it('returns grounded status and exact delay reason code via tool calls without inventing state', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 2 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = await createAndPayOrder(cust.token, rest.id, 'ai-1');
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    // Create an expired offer to trigger OFFER_TIMEOUT_CHURN
    await DispatchOffer.create({
      orderId: order.id,
      riderId: actors.riders[0].id,
      status: 'EXPIRED',
      expiresAt: new Date(Date.now() - 5000),
    });

    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({
        order_id: order.id,
        question: 'Where is my order and why is it late?',
      });

    expect(supportRes.status).toBe(200);
    expect(supportRes.body.grounded).toBe(true);
    expect(supportRes.body.status).toBe('READY');
    expect(supportRes.body.answer).toContain('READY');
    expect(supportRes.body.delayClassification.reason).toBe('OFFER_TIMEOUT_CHURN');
    expect(supportRes.body.toolCalls.map((t: { tool: string }) => t.tool)).toContain('get_order');
    expect(supportRes.body.toolCalls.map((t: { tool: string }) => t.tool)).toContain('classify_delay');
  });
});

describe('Bonus: Surge-Aware Multiplier & Sliding-Window Rate Limiting', () => {
  it('scales surge multiplier dynamically when demand exceeds free rider slots', async () => {
    const actors = await provisionActors({ riders: 1, restaurants: 1, customers: 1, capacity: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const o1 = await createAndPayOrder(cust.token, rest.id, 'surge-1');
    const o2 = await createAndPayOrder(cust.token, rest.id, 'surge-2');
    const o3 = await createAndPayOrder(cust.token, rest.id, 'surge-3');

    await Order.updateMany(
      { _id: { $in: [o1.id, o2.id, o3.id] } },
      { $set: { status: 'READY', assignedRiderId: null } },
    );

    const surge = await computeSurgeSnapshot(true);
    expect(surge.unassignedReadyOrders).toBe(3);
    expect(surge.availableRiderSlots).toBe(1);
    expect(surge.multiplier).toBe(1.75);
    expect(surge.level).toBe('PEAK');
  });

  it('emits X-RateLimit headers and rejects excess requests with 429 RATE_LIMIT_EXCEEDED', async () => {
    const limitedApp = express();
    limitedApp.use(
      createRateLimiter({ windowMs: 10_000, maxRequests: 2, keyPrefix: 'test' }),
    );
    limitedApp.get('/ping', (_req, res) => res.json({ ok: true }));
    limitedApp.use(
      (err: { statusCode?: number; code?: string; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(err.statusCode ?? 500).json({ error: { code: err.code, message: err.message } });
      },
    );

    const r1 = await request(limitedApp).get('/ping');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('2');

    const r2 = await request(limitedApp).get('/ping');
    expect(r2.status).toBe(200);

    const r3 = await request(limitedApp).get('/ping');
    expect(r3.status).toBe(429);
    expect(r3.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});

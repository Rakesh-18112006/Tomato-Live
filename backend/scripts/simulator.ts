import crypto from 'node:crypto';

/**
 * Tomato Live G2 Load Simulator
 * Spawns 100 moving riders + 200 (or 300) concurrent orders against a running backend,
 * pays via HMAC-SHA256 signed webhooks, accepts offers concurrently, simulates GPS pings,
 * delivers orders, and verifies ZERO double assignments and ZERO capacity violations.
 *
 * Usage:
 *   npm run simulate
 *   BASE_URL=http://localhost:4000 RIDERS=100 ORDERS=200 npm run simulate
 */

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:4000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.RESTAURANTS ?? 15);
const NUM_CUSTOMERS = Number(process.env.CUSTOMERS ?? 40);
const NUM_ORDERS = Number(process.env.ORDERS ?? 200);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY ?? 2);

const CENTER = { lat: 12.9716, lng: 77.5946 };

interface Actor {
  id: string;
  token: string;
  capacity?: number;
  lat: number;
  lng: number;
}

function signWebhook(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api<T>(
  path: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers ?? {}),
  };
  const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: bodyStr,
  });
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = text as unknown as T;
  }
  return { status: res.status, data };
}

function randomNear(base: { lat: number; lng: number }, spread = 0.02) {
  return {
    lat: Number((base.lat + (Math.random() - 0.5) * spread).toFixed(6)),
    lng: Number((base.lng + (Math.random() - 0.5) * spread).toFixed(6)),
  };
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const start = Date.now();
  console.log(`\n🚀 Tomato Live Simulator starting against ${BASE_URL}`);
  console.log(`   Riders: ${NUM_RIDERS} (capacity ${RIDER_CAPACITY}) | Restaurants: ${NUM_RESTAURANTS} | Orders: ${NUM_ORDERS}\n`);

  // 1. Provision actors
  const actorsRes = await api<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to provision eval actors: HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: Actor[] = actorsRes.data.riders.map((r) => ({ ...r, ...randomNear(CENTER, 0.025) }));
  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;

  // 2. Start background rider GPS ping loop (moving riders)
  let running = true;
  let totalPings = 0;
  const pingLoop = (async () => {
    while (running) {
      await Promise.all(
        riders.map(async (r) => {
          r.lat = Number((r.lat + (Math.random() - 0.5) * 0.0012).toFixed(6));
          r.lng = Number((r.lng + (Math.random() - 0.5) * 0.0012).toFixed(6));
          const res = await api(`/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: { lat: r.lat, lng: r.lng, speedKmh: 22 + Math.random() * 10 },
          });
          if (res.status === 200) totalPings++;
        }),
      );
      await sleep(800);
    }
  })();

  // 3. Create, pay (signed webhook), and mark READY all orders in waves
  const orderAssignments = new Map<string, string>(); // orderId -> riderId
  const riderLoad = new Map<string, Set<string>>();
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let createdOrders = 0;
  let paidOrders = 0;
  let readyOrders = 0;
  let deliveredOrders = 0;
  const orderMap = new Map<string, { id: string; restaurantToken: string }>();

  const waveSize = 25;
  for (let i = 0; i < NUM_ORDERS; i += waveSize) {
    const wave = Array.from({ length: Math.min(waveSize, NUM_ORDERS - i) }, (_, k) => i + k);
    await Promise.all(
      wave.map(async (idx) => {
        const cust = customers[idx % customers.length];
        const rest = restaurants[idx % restaurants.length];
        const orderRes = await api<{ id: string; status: string; total: number }>('/api/orders', {
          method: 'POST',
          token: cust.token,
          headers: { 'Idempotency-Key': `sim-${start}-${idx}` },
          body: {
            restaurant_id: rest.id,
            items: [
              { name: 'Tomato Margherita', quantity: 1, price: 240 },
              { name: 'Garlic Bread', quantity: 1, price: 110 },
            ],
            dropoff: randomNear(CENTER, 0.03),
          },
        });

        if (orderRes.status !== 201 && orderRes.status !== 200) return;
        createdOrders++;
        const order = orderRes.data;
        orderMap.set(order.id, { id: order.id, restaurantToken: rest.token });

        // Signed payment webhook
        const webhookBody = JSON.stringify({
          id: `evt_sim_${start}_${idx}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: order.total },
        });
        const sig = signWebhook(webhookBody, WEBHOOK_SECRET);
        const payRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
          body: webhookBody,
        });
        if (payRes.status === 200) paidOrders++;

        // Mark order READY -> enqueues async dispatch job
        const readyRes = await api(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: rest.token,
          body: { status: 'READY' },
        });
        if (readyRes.status === 200) readyOrders++;
      }),
    );
    process.stdout.write(`\r   Dispatched wave: ${Math.min(i + waveSize, NUM_ORDERS)}/${NUM_ORDERS} orders...`);
    await sleep(250);
  }
  console.log('\n');

  // 4. Rider offer poll + accept + pickup + deliver loop
  const deadline = Date.now() + 90_000;
  while (deliveredOrders < readyOrders && Date.now() < deadline) {
    await Promise.all(
      riders.map(async (r) => {
        const offersRes = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { token: r.token },
        );
        if (offersRes.status !== 200 || !offersRes.data.offers?.length) return;

        for (const offer of offersRes.data.offers) {
          const accRes = await api<{ orderId: string; riderId: string }>(
            `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', token: r.token },
          );
          if (accRes.status === 200) {
            if (!orderMap.has(offer.order_id)) {
              // Skip orphaned orders from earlier runs when reporting this run's metrics
              await api(`/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'PICKED_UP' },
              });
              await api(`/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'DELIVERED' },
              });
              return;
            }
            if (orderAssignments.has(offer.order_id)) {
              doubleAssignments++;
            } else {
              orderAssignments.set(offer.order_id, r.id);
            }
            const active = riderLoad.get(r.id) ?? new Set<string>();
            active.add(offer.order_id);
            riderLoad.set(r.id, active);
            if (active.size > (r.capacity ?? RIDER_CAPACITY)) {
              capacityViolations++;
            }

            // Pick up & deliver shortly after so rider slots recycle like a real 2-min burst!
            await api(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'PICKED_UP' },
            });
            await sleep(50);
            const delivRes = await api(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'DELIVERED' },
            });
            if (delivRes.status === 200) {
              deliveredOrders++;
              active.delete(offer.order_id);
            }
          }
        }
      }),
    );

    process.stdout.write(
      `\r   Progress: assigned=${orderAssignments.size}/${readyOrders} delivered=${deliveredOrders}/${readyOrders} pings=${totalPings}`,
    );
    await sleep(300);
  }

  running = false;
  await pingLoop;

  const elapsedSec = ((Date.now() - start) / 1000).toFixed(1);
  console.log('\n\n════════════════════════════════════════════');
  console.log('📊 Tomato Live Simulation Report');
  console.log('════════════════════════════════════════════');
  console.log(`Elapsed time         : ${elapsedSec}s`);
  console.log(`Orders created       : ${createdOrders}/${NUM_ORDERS}`);
  console.log(`Orders paid          : ${paidOrders}/${createdOrders}`);
  console.log(`Orders READY         : ${readyOrders}/${paidOrders}`);
  console.log(`Orders assigned      : ${orderAssignments.size}/${readyOrders}`);
  console.log(`Orders delivered     : ${deliveredOrders}/${readyOrders}`);
  console.log(`Location pings sent  : ${totalPings}`);
  console.log(`Double assignments   : ${doubleAssignments} ${doubleAssignments === 0 ? '✅' : '❌'}`);
  console.log(`Capacity violations  : ${capacityViolations} ${capacityViolations === 0 ? '✅' : '❌'}`);
  console.log('════════════════════════════════════════════\n');

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});

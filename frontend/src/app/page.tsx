'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface LatLng {
  lat: number;
  lng: number;
}

interface OrderDto {
  id: string;
  status: string;
  total: number;
  surgeMultiplier: number;
  paymentStatus: string;
  assignedRiderId: string | null;
  batchId: string | null;
  etaMinutes: number | null;
  pickupLocation: LatLng | null;
  dropoffLocation: LatLng | null;
}

interface RiderDto {
  id: string;
  name: string;
  isOnline: boolean;
  capacity: number;
  activeOrderCount: number;
  location: LatLng | null;
}

interface MetricsDto {
  surge: { multiplier: number; level: string; unassignedReadyOrders: number; availableRiderSlots: number };
  queue: { queued: number; processing: number; failed: number };
  offers: { pending: number };
  batching: { batchedOrders: number };
  fleet: { onlineRiders: number };
  orders: Record<string, number>;
}

interface SupportResult {
  answer: string;
  status: string;
  engine: string;
  delayClassification: {
    reason: string;
    severity: string;
    summary: string;
    recommendedAction: string;
  };
  toolCalls: Array<{ tool: string }>;
}

export default function ControlTowerPage() {
  const [adminToken, setAdminToken] = useState<string>('');
  const [orders, setOrders] = useState<OrderDto[]>([]);
  const [riders, setRiders] = useState<RiderDto[]>([]);
  const [metrics, setMetrics] = useState<MetricsDto | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [logs, setLogs] = useState<Array<{ time: string; type: string; text: string }>>([]);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [question, setQuestion] = useState('Where is my order and why is it late?');
  const [aiResult, setAiResult] = useState<SupportResult | null>(null);
  const sseRef = useRef<EventSource | null>(null);

  const pushLog = (type: string, text: string) => {
    setLogs((prev) => [{ time: new Date().toLocaleTimeString(), type, text }, ...prev.slice(0, 39)]);
  };

  const refreshState = async (token: string) => {
    const headers = { Authorization: `Bearer ${token}` };
    const [mRes, oRes, rRes] = await Promise.all([
      fetch(`${API_BASE}/api/dispatch/metrics`, { headers }),
      fetch(`${API_BASE}/api/orders?limit=40`, { headers }),
      fetch(`${API_BASE}/api/riders`, { headers }),
    ]);
    if (mRes.ok) setMetrics(await mRes.json());
    if (oRes.ok) {
      const data = await oRes.json();
      setOrders(data.orders ?? []);
      if (!selectedOrderId && data.orders?.length) {
        setSelectedOrderId(data.orders[0].id);
      }
    }
    if (rRes.ok) {
      const data = await rRes.json();
      setRiders(data.riders ?? []);
    }
  };

  const ensureAdminSession = async (): Promise<string> => {
    if (adminToken) return adminToken;
    const email = `ops-${Date.now()}@tomato.local`;
    const reg = await fetch(`${API_BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Control Tower Admin', email, password: 'password123', role: 'admin' }),
    });
    const data = await reg.json();
    setAdminToken(data.token);
    return data.token;
  };

  useEffect(() => {
    if (!adminToken) return;
    void refreshState(adminToken);

    const es = new EventSource(`${API_BASE}/api/tracking/live?token=${encodeURIComponent(adminToken)}`);
    sseRef.current = es;

    es.addEventListener('connected', () => {
      setConnected(true);
      pushLog('sse', 'Connected to live ops stream');
    });

    const handleEvt = (evtName: string) => (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data);
        pushLog(evtName, `${parsed.orderId ? `order ${parsed.orderId.slice(-5)}: ` : ''}${JSON.stringify(parsed.data).slice(0, 90)}`);
      } catch {
        pushLog(evtName, 'event received');
      }
      void refreshState(adminToken);
    };

    ['order.created', 'order.payment', 'order.status', 'order.offer', 'order.assigned', 'order.location', 'rider.offline'].forEach(
      (evt) => es.addEventListener(evt, handleEvt(evt)),
    );

    es.onerror = () => setConnected(false);
    return () => {
      es.close();
      sseRef.current = null;
    };
  }, [adminToken]);

  const launchDemoWave = async () => {
    setBusy(true);
    try {
      const token = await ensureAdminSession();
      const actorsRes = await fetch(`${API_BASE}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 6,
          restaurants: 2,
          customers: 3,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      const actors = await actorsRes.json();

      pushLog('demo', `Spawned ${actors.riders.length} riders & ${actors.restaurants.length} kitchens`);

      // Place 3 orders, sign & pay via server-side HMAC webhook helper, mark READY
      for (let i = 0; i < 3; i++) {
        const cust = actors.customers[i % actors.customers.length];
        const rest = actors.restaurants[i % actors.restaurants.length];

        const orderRes = await fetch(`${API_BASE}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cust.token}`,
            'Idempotency-Key': `demo-${Date.now()}-${i}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: i === 0 ? 'Butter Chicken Bowl' : 'Tomato Margherita', quantity: 1, price: 280 + i * 40 }],
            dropoff: {
              lat: 12.9716 + (Math.random() - 0.5) * 0.018,
              lng: 77.5946 + (Math.random() - 0.5) * 0.018,
            },
          }),
        });
        const order = await orderRes.json();
        setSelectedOrderId(order.id);

        await fetch('/api/sign-webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: order.id, amount: order.total }),
        });

        await fetch(`${API_BASE}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
      }

      await refreshState(token);
      pushLog('demo', 'Orders created, HMAC-paid, and queued for async dispatch!');
    } catch (err) {
      pushLog('error', err instanceof Error ? err.message : 'Demo wave failed');
    } finally {
      setBusy(false);
    }
  };

  const askAiSupport = async () => {
    if (!selectedOrderId) return;
    setBusy(true);
    try {
      const token = await ensureAdminSession();
      const res = await fetch(`${API_BASE}/api/support/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ order_id: selectedOrderId, question }),
      });
      if (res.ok) {
        setAiResult(await res.json());
      }
    } finally {
      setBusy(false);
    }
  };

  // Compute SVG map bounds dynamically around active pins
  const bounds = useMemo(() => {
    const pts: LatLng[] = [];
    for (const r of riders) if (r.location) pts.push(r.location);
    for (const o of orders) {
      if (o.pickupLocation) pts.push(o.pickupLocation);
      if (o.dropoffLocation) pts.push(o.dropoffLocation);
    }
    if (pts.length === 0) {
      return { minLat: 12.96, maxLat: 12.985, minLng: 77.58, maxLng: 77.61 };
    }
    const pad = 0.004;
    return {
      minLat: Math.min(...pts.map((p) => p.lat)) - pad,
      maxLat: Math.max(...pts.map((p) => p.lat)) + pad,
      minLng: Math.min(...pts.map((p) => p.lng)) - pad,
      maxLng: Math.max(...pts.map((p) => p.lng)) + pad,
    };
  }, [riders, orders]);

  const project = (pt: LatLng) => {
    const x = ((pt.lng - bounds.minLng) / Math.max(0.0001, bounds.maxLng - bounds.minLng)) * 760 + 20;
    const y = 390 - ((pt.lat - bounds.minLat) / Math.max(0.0001, bounds.maxLat - bounds.minLat)) * 370;
    return { x, y };
  };

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">🍅</div>
          <div>
            <h1>Tomato Live — Dispatch Control Tower</h1>
            <p>Async Queue • MongoDB 2dsphere GEO • Atomic 3-Phase CAS • Live SSE • Grounded AI</p>
          </div>
        </div>
        <div className="actions">
          <button className="btn" onClick={() => void ensureAdminSession()} disabled={Boolean(adminToken)}>
            {adminToken ? 'Connected as Admin' : 'Connect Live Stream'}
          </button>
          <button className="btn btn-primary" onClick={() => void launchDemoWave()} disabled={busy}>
            {busy ? 'Dispatching...' : 'Launch Live Demo Wave'}
          </button>
          <a className="btn" href={`${API_BASE}/docs`} target="_blank" rel="noreferrer">
            OpenAPI /docs ↗
          </a>
        </div>
      </header>

      <section className="kpis">
        <div className="card">
          <div className="kpi-label">Surge Multiplier</div>
          <div className="kpi-value" style={{ color: metrics && metrics.surge.multiplier > 1 ? 'var(--amber)' : 'var(--green)' }}>
            {metrics ? `${metrics.surge.multiplier.toFixed(2)}x` : '1.00x'}
          </div>
          <div className="kpi-sub">{metrics?.surge.level ?? 'NORMAL'} demand/supply</div>
        </div>
        <div className="card">
          <div className="kpi-label">Online Riders</div>
          <div className="kpi-value" style={{ color: 'var(--blue)' }}>{metrics?.fleet.onlineRiders ?? 0}</div>
          <div className="kpi-sub">{metrics?.surge.availableRiderSlots ?? 0} free carry slots</div>
        </div>
        <div className="card">
          <div className="kpi-label">Dispatch Queue</div>
          <div className="kpi-value">{metrics?.queue.queued ?? 0}</div>
          <div className="kpi-sub">{metrics?.offers.pending ?? 0} active 30s offers</div>
        </div>
        <div className="card">
          <div className="kpi-label">Batched Orders</div>
          <div className="kpi-value" style={{ color: 'var(--purple)' }}>{metrics?.batching.batchedOrders ?? 0}</div>
          <div className="kpi-sub">Shared route capacity</div>
        </div>
        <div className="card">
          <div className="kpi-label">Delivered</div>
          <div className="kpi-value" style={{ color: 'var(--green)' }}>{metrics?.orders.DELIVERED ?? 0}</div>
          <div className="kpi-sub">Zero double assignments</div>
        </div>
      </section>

      <section className="grid-main">
        <div className="card">
          <div className="card-header">
            <span className="card-title">Live City Dispatch Radar</span>
            <span className="live-dot">{connected ? 'SSE LIVE' : 'IDLE'}</span>
          </div>
          <div className="map-wrap">
            <svg viewBox="0 0 800 410" width="100%" height="100%">
              {[100, 200, 300, 400, 500, 600, 700].map((x) => (
                <line key={x} x1={x} y1={0} x2={x} y2={410} stroke="#162136" strokeWidth={1} />
              ))}
              {[80, 160, 240, 320].map((y) => (
                <line key={y} x1={0} y1={y} x2={800} y2={y} stroke="#162136" strokeWidth={1} />
              ))}

              {/* Route lines */}
              {orders.map((o) => {
                if (!o.pickupLocation || !o.dropoffLocation) return null;
                const p = project(o.pickupLocation);
                const d = project(o.dropoffLocation);
                return (
                  <g key={`route-${o.id}`}>
                    <line
                      x1={p.x}
                      y1={p.y}
                      x2={d.x}
                      y2={d.y}
                      stroke={o.batchId ? '#ff4d2d' : '#2a3d61'}
                      strokeDasharray={o.batchId ? '0' : '4 4'}
                      strokeWidth={o.id === selectedOrderId ? 2.5 : 1.3}
                      opacity={0.7}
                    />
                    <rect x={p.x - 5} y={p.y - 5} width={10} height={10} rx={2} fill="#f59e0b" />
                    <circle cx={d.x} cy={d.y} r={5} fill="#38bdf8" />
                  </g>
                );
              })}

              {/* Moving riders */}
              {riders.map((r) => {
                if (!r.location) return null;
                const p = project(r.location);
                return (
                  <g key={r.id}>
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={r.activeOrderCount > 0 ? 11 : 8}
                      fill={r.isOnline ? (r.activeOrderCount > 0 ? 'rgba(255,77,45,0.22)' : 'rgba(16,185,129,0.2)') : 'rgba(145,161,186,0.15)'}
                    />
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={5}
                      fill={r.isOnline ? (r.activeOrderCount > 0 ? '#ff4d2d' : '#10b981') : '#64748b'}
                    />
                  </g>
                );
              })}
            </svg>
          </div>
          <div className="legend">
            <span><i className="dot" style={{ background: '#10b981' }} /> Free Rider</span>
            <span><i className="dot" style={{ background: '#ff4d2d' }} /> Assigned / Batched Rider</span>
            <span><i className="dot" style={{ background: '#f59e0b' }} /> Restaurant Pickup</span>
            <span><i className="dot" style={{ background: '#38bdf8' }} /> Customer Dropoff</span>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <span className="card-title">Live Orders ({orders.length})</span>
          </div>
          <div className="orders-list">
            {orders.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 12, padding: '18px 0' }}>
                Click <strong>Launch Live Demo Wave</strong> to provision actors, send signed payment webhooks, and watch async dispatch in real time.
              </div>
            ) : (
              orders.map((o) => (
                <div
                  key={o.id}
                  className={`order-row ${selectedOrderId === o.id ? 'selected' : ''}`}
                  onClick={() => setSelectedOrderId(o.id)}
                >
                  <div className="order-row-top">
                    <span>#{o.id.slice(-6)} • ₹{o.total}</span>
                    <div>
                      <span className={`pill pill-${o.status}`}>{o.status}</span>
                      {o.batchId && <span className="pill pill-batch">BATCH</span>}
                    </div>
                  </div>
                  <div className="order-row-meta">
                    <span>ETA: {o.etaMinutes ? `${o.etaMinutes} min` : '—'} • Surge {o.surgeMultiplier}x</span>
                    <span>{o.assignedRiderId ? `Rider ${o.assignedRiderId.slice(-4)}` : 'Unassigned'}</span>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="support-box">
            <div className="card-title" style={{ marginBottom: 4 }}>Grounded AI Support (Tool Calling)</div>
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
              {selectedOrderId ? `Inspecting order #${selectedOrderId.slice(-6)}` : 'Select an order above'}
            </div>
            <div className="input-row">
              <input
                className="input"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask: Where is my order? Why is it late?"
              />
              <button className="btn btn-primary" onClick={() => void askAiSupport()} disabled={!selectedOrderId || busy}>
                Ask
              </button>
            </div>
            {aiResult && (
              <div className="ai-answer">
                <div style={{ marginBottom: 6 }}>
                  <span className="pill pill-READY">{aiResult.delayClassification.reason}</span>
                  <span style={{ color: 'var(--muted)', fontSize: 10, marginLeft: 8 }}>
                    Tools: {aiResult.toolCalls.map((t) => t.tool).join(', ')}
                  </span>
                </div>
                <div>{aiResult.answer}</div>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="card" style={{ marginTop: 16 }}>
        <div className="card-header">
          <span className="card-title">Realtime Event Bus Stream</span>
        </div>
        <div className="log-feed">
          {logs.length === 0 ? (
            <div>Waiting for SSE events...</div>
          ) : (
            logs.map((l, idx) => (
              <div key={idx} className="log-line">
                [{l.time}] <strong>{l.type}</strong> {l.text}
              </div>
            ))
          )}
        </div>
      </section>
    </main>
  );
}

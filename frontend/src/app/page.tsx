'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bike,
  CheckCircle2,
  Crosshair,
  ExternalLink,
  Layers,
  Loader2,
  MapPin,
  Radio,
  Sparkles,
  Zap,
  Flame,
  Play,
  Square,
} from 'lucide-react';
import type { MapOrder, MapRider } from '@/components/LiveDispatchMap';

const LiveDispatchMap = dynamic(() => import('@/components/LiveDispatchMap'), {
  ssr: false,
  loading: () => (
    <div
      style={{
        height: '100%',
        display: 'grid',
        placeItems: 'center',
        color: '#64748b',
        fontSize: 13,
      }}
    >
      Loading interactive city map...
    </div>
  ),
});

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface MetricsDto {
  surge: {
    multiplier: number;
    level: string;
    unassignedReadyOrders: number;
    availableRiderSlots: number;
  };
  queue: { queued: number; processing: number; failed: number };
  offers: { pending: number };
  batching: { batchedOrders: number };
  fleet: { onlineRiders: number };
  orders: Record<string, number>;
}

interface OrderDto extends MapOrder {
  paymentStatus: string;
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

interface ActiveSimActor {
  id: string;
  token: string;
  lat: number;
  lng: number;
}

type OrderFilter = 'ALL' | 'ACTIVE' | 'READY' | 'DELIVERED';

export default function ControlTowerPage() {
  const [adminToken, setAdminToken] = useState<string>('');
  const [orders, setOrders] = useState<OrderDto[]>([]);
  const [riders, setRiders] = useState<MapRider[]>([]);
  const [metrics, setMetrics] = useState<MetricsDto | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [filter, setFilter] = useState<OrderFilter>('ALL');
  const [logs, setLogs] = useState<Array<{ id: number; time: string; type: string; text: string }>>([]);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [fitSignal, setFitSignal] = useState(0);
  const [question, setQuestion] = useState('Where is my order and why is it late?');
  const [aiResult, setAiResult] = useState<SupportResult | null>(null);

  const sseRef = useRef<EventSource | null>(null);
  const logSeqRef = useRef(1);
  const simTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const simRidersRef = useRef<ActiveSimActor[]>([]);

  const pushLog = useCallback((type: string, text: string) => {
    const id = logSeqRef.current++;
    setLogs((prev) => [{ id, time: new Date().toLocaleTimeString(), type, text }, ...prev.slice(0, 49)]);
  }, []);

  const refreshState = useCallback(
    async (token: string) => {
      try {
        const headers = { Authorization: `Bearer ${token}` };
        const [mRes, oRes, rRes] = await Promise.all([
          fetch(`${API_BASE}/api/dispatch/metrics`, { headers }),
          fetch(`${API_BASE}/api/orders?limit=60`, { headers }),
          fetch(`${API_BASE}/api/riders`, { headers }),
        ]);
        if (mRes.ok) setMetrics(await mRes.json());
        if (oRes.ok) {
          const data = await oRes.json();
          const list = (data.orders ?? []) as OrderDto[];
          setOrders(list);
          setSelectedOrderId((prev) => prev || list[0]?.id || '');
        }
        if (rRes.ok) {
          const data = await rRes.json();
          setRiders(data.riders ?? []);
        }
      } catch {
        setErrorMsg('Unable to reach backend API at ' + API_BASE);
      }
    },
    [],
  );

  const ensureAdminSession = async (): Promise<string> => {
    if (adminToken) return adminToken;
    const email = `ops-${crypto.randomUUID().slice(0, 8)}@tomato.local`;
    const reg = await fetch(`${API_BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Operations Admin',
        email,
        password: crypto.randomUUID(),
        role: 'admin',
      }),
    });
    if (!reg.ok) {
      throw new Error('Failed to create admin session');
    }
    const data = await reg.json();
    setAdminToken(data.token);
    return data.token;
  };

  // Connect global SSE stream when authenticated
  useEffect(() => {
    if (!adminToken) return;
    void refreshState(adminToken);

    const es = new EventSource(`${API_BASE}/api/tracking/live?token=${encodeURIComponent(adminToken)}`);
    sseRef.current = es;

    es.addEventListener('connected', () => {
      setConnected(true);
      setErrorMsg('');
      pushLog('sse.connected', 'Live operations stream active');
    });

    const handleEvt = (evtName: string) => (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data);
        const orderHint = parsed.orderId ? `#${String(parsed.orderId).slice(-6)} · ` : '';
        if (evtName === 'order.location') {
          const eta = parsed.data?.etaMinutes ? `ETA ${parsed.data.etaMinutes} min` : '';
          pushLog(evtName, `${orderHint}rider moved ${eta}`);
        } else if (evtName === 'order.status') {
          pushLog(evtName, `${orderHint}${parsed.data?.previousStatus ?? ''} → ${parsed.data?.status ?? ''}`);
        } else if (evtName === 'order.assigned') {
          pushLog(evtName, `${orderHint}assigned${parsed.data?.isBatched ? ' (batched)' : ''}`);
        } else if (evtName === 'order.offer') {
          pushLog(evtName, `${orderHint}${parsed.data?.distanceKm ?? '?'} km offer sent`);
        } else if (evtName === 'rider.offline') {
          pushLog(evtName, `rider ${String(parsed.riderId ?? parsed.data?.riderId ?? '').slice(-5)} silent >60s`);
        } else {
          pushLog(evtName, `${orderHint}${parsed.data?.status ?? parsed.data?.paymentStatus ?? 'updated'}`);
        }
      } catch {
        pushLog(evtName, 'event received');
      }
      void refreshState(adminToken);
    };

    [
      'order.created',
      'order.payment',
      'order.status',
      'order.offer',
      'order.assigned',
      'order.location',
      'rider.offline',
    ].forEach((evt) => es.addEventListener(evt, handleEvt(evt)));

    es.onerror = () => setConnected(false);

    return () => {
      es.close();
      sseRef.current = null;
    };
  }, [adminToken, pushLog, refreshState]);

  // Cleanup rider simulation loop on unmount
  useEffect(() => {
    return () => {
      if (simTimerRef.current) clearInterval(simTimerRef.current);
    };
  }, []);

  const stopLiveRiderLoop = () => {
    if (simTimerRef.current) {
      clearInterval(simTimerRef.current);
      simTimerRef.current = null;
    }
    setSimulating(false);
    pushLog('fleet.paused', 'Live rider movement stopped');
  };

  /**
   * Provisions real actors via /api/eval/actors, creates orders with Idempotency-Key,
   * signs real HMAC-SHA256 webhooks via /api/sign-webhook, marks READY, and optionally
   * drives real rider GPS pings + accept + pickup + deliver cycles over the live map.
   */
  const launchLiveDispatch = async (autoDriveRiders: boolean) => {
    setBusy(true);
    setErrorMsg('');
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
      if (!actorsRes.ok) throw new Error('Eval actors endpoint returned an error');
      const actors = await actorsRes.json();

      // Track newly provisioned riders for live GPS movement loop
      simRidersRef.current = (actors.riders as Array<{ id: string; token: string }>).map((r) => ({
        id: r.id,
        token: r.token,
        lat: 12.9716 + (Math.random() - 0.5) * 0.016,
        lng: 77.5946 + (Math.random() - 0.5) * 0.016,
      }));

      // Place 3 orders near Bengaluru neighborhoods (Indiranagar / MG Road / Koramangala axis)
      const dropoffTargets = [
        { lat: 12.9765, lng: 77.6035 },
        { lat: 12.9772, lng: 77.6048 },
        { lat: 12.9668, lng: 77.5889 },
      ];

      for (let i = 0; i < 3; i++) {
        const cust = actors.customers[i % actors.customers.length];
        const rest = actors.restaurants[i % actors.restaurants.length];

        const orderRes = await fetch(`${API_BASE}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cust.token}`,
            'Idempotency-Key': `live-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: `Dish #${i + 1}`, quantity: 1, price: 220 + i * 45 }],
            dropoff: dropoffTargets[i],
          }),
        });
        if (!orderRes.ok) continue;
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

      // Send initial coordinates so riders appear evenly across the street map
      await Promise.all(
        simRidersRef.current.map((r) =>
          fetch(`${API_BASE}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: r.lat, lng: r.lng, speedKmh: 26 }),
          }),
        ),
      );

      await refreshState(token);
      setFitSignal((n) => n + 1);
      pushLog('dispatch.wave', '3 orders created, HMAC-paid & queued for async dispatch');

      if (autoDriveRiders) {
        if (simTimerRef.current) clearInterval(simTimerRef.current);
        setSimulating(true);
        const orderProgress = new Map<string, { riderToken: string; ticks: number; target: { lat: number; lng: number } }>();

        simTimerRef.current = setInterval(async () => {
          const activeRiders = simRidersRef.current;
          // 1. Check offers & accept for live riders
          for (const r of activeRiders) {
            const offersRes = await fetch(`${API_BASE}/api/riders/${r.id}/offers`, {
              headers: { Authorization: `Bearer ${r.token}` },
            });
            if (offersRes.ok) {
              const data = await offersRes.json();
              for (const offer of data.offers ?? []) {
                const acc = await fetch(
                  `${API_BASE}/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                  { method: 'POST', headers: { Authorization: `Bearer ${r.token}` } },
                );
                if (acc.ok) {
                  const ordRes = await fetch(`${API_BASE}/api/orders/${offer.order_id}`, {
                    headers: { Authorization: `Bearer ${token}` },
                  });
                  const ordData = ordRes.ok ? await ordRes.json() : null;
                  const target = ordData?.dropoffLocation ?? { lat: 12.9765, lng: 77.6035 };
                  orderProgress.set(offer.order_id, { riderToken: r.token, ticks: 0, target });
                  await fetch(`${API_BASE}/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
                    body: JSON.stringify({ status: 'PICKED_UP' }),
                  });
                }
              }
            }

            // 2. Smoothly glide rider GPS coordinate
            const assignedEntry = Array.from(orderProgress.entries()).find(
              ([, info]) => info.riderToken === r.token,
            );
            if (assignedEntry) {
              const [oId, info] = assignedEntry;
              r.lat = Number((r.lat + (info.target.lat - r.lat) * 0.28).toFixed(6));
              r.lng = Number((r.lng + (info.target.lng - r.lng) * 0.28).toFixed(6));
              info.ticks += 1;
              if (info.ticks >= 6) {
                await fetch(`${API_BASE}/api/orders/${oId}/status`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.riderToken}` },
                  body: JSON.stringify({ status: 'DELIVERED' }),
                });
                orderProgress.delete(oId);
              }
            } else {
              r.lat = Number((r.lat + (Math.random() - 0.5) * 0.0007).toFixed(6));
              r.lng = Number((r.lng + (Math.random() - 0.5) * 0.0007).toFixed(6));
            }

            await fetch(`${API_BASE}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ lat: r.lat, lng: r.lng, speedKmh: 24 + Math.random() * 8 }),
            });
          }
        }, 1600);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to launch live dispatch');
    } finally {
      setBusy(false);
    }
  };

  const askAiSupport = async () => {
    if (!selectedOrderId) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const token = await ensureAdminSession();
      const res = await fetch(`${API_BASE}/api/support/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ order_id: selectedOrderId, question }),
      });
      if (!res.ok) throw new Error('Support API returned an error');
      setAiResult(await res.json());
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to query AI support');
    } finally {
      setBusy(false);
    }
  };

  const filteredOrders = useMemo(() => {
    if (filter === 'ALL') return orders;
    if (filter === 'READY') return orders.filter((o) => o.status === 'READY');
    if (filter === 'DELIVERED') return orders.filter((o) => o.status === 'DELIVERED');
    return orders.filter((o) => ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status));
  }, [orders, filter]);

  const logTone = (type: string) => {
    if (type.includes('offline') || type.includes('error')) return 'warn';
    if (type.includes('connected') || type.includes('assigned') || type.includes('payment')) return 'ok';
    if (type.includes('location') || type.includes('offer')) return 'info';
    return '';
  };

  return (
    <>
      <div className="topbar-wrap">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <Flame size={20} strokeWidth={2.4} />
            </div>
            <div>
              <div className="brand-title">
                <h1>Tomato Live</h1>
                <span className="brand-tag">Ops Console</span>
              </div>
              <p>Real-time dispatch queue, geospatial fleet tracking, SSE ETA & grounded AI support</p>
            </div>
          </div>

          <div className="actions">
            <button
              className="btn"
              onClick={() => void ensureAdminSession()}
              disabled={Boolean(adminToken)}
            >
              <Radio size={14} />
              {adminToken ? 'Admin Connected' : 'Connect Live Stream'}
            </button>

            {simulating ? (
              <button className="btn btn-subtle" onClick={stopLiveRiderLoop}>
                <Square size={13} />
                Stop Rider Loop
              </button>
            ) : (
              <button
                className="btn btn-primary"
                onClick={() => void launchLiveDispatch(true)}
                disabled={busy}
              >
                {busy ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                {busy ? 'Dispatching...' : 'Dispatch Live Orders'}
              </button>
            )}

            <button
              className="btn btn-subtle"
              onClick={() => void launchLiveDispatch(false)}
              disabled={busy}
              title="Creates orders & queues offers without auto-accepting (great for testing 30s timeout & AI delay classifier)"
            >
              <Zap size={14} />
              Test Timeout Wave
            </button>

            <a className="btn" href={`${API_BASE}/docs`} target="_blank" rel="noreferrer">
              API Docs
              <ExternalLink size={13} />
            </a>
          </div>
        </header>
      </div>

      <main className="shell">
        {errorMsg && (
          <div className="error-banner">
            <span>{errorMsg}</span>
            <button className="btn btn-sm" onClick={() => setErrorMsg('')}>
              Dismiss
            </button>
          </div>
        )}

        <section className="kpis">
          <div className="card kpi-card">
            <div>
              <div className="kpi-label">Surge Multiplier</div>
              <div className="kpi-value">
                {metrics ? `${metrics.surge.multiplier.toFixed(2)}x` : '1.00x'}
              </div>
              <div className="kpi-sub">{metrics?.surge.level ?? 'NORMAL'} demand / supply</div>
            </div>
            <div className="kpi-icon kpi-icon-amber">
              <Zap size={18} />
            </div>
          </div>

          <div className="card kpi-card">
            <div>
              <div className="kpi-label">Online Riders</div>
              <div className="kpi-value">{metrics?.fleet.onlineRiders ?? 0}</div>
              <div className="kpi-sub">{metrics?.surge.availableRiderSlots ?? 0} open carry slots</div>
            </div>
            <div className="kpi-icon kpi-icon-emerald">
              <Bike size={18} />
            </div>
          </div>

          <div className="card kpi-card">
            <div>
              <div className="kpi-label">Dispatch Queue</div>
              <div className="kpi-value">{metrics?.queue.queued ?? 0}</div>
              <div className="kpi-sub">{metrics?.offers.pending ?? 0} active 30s offers</div>
            </div>
            <div className="kpi-icon kpi-icon-sky">
              <Activity size={18} />
            </div>
          </div>

          <div className="card kpi-card">
            <div>
              <div className="kpi-label">Batched Orders</div>
              <div className="kpi-value">{metrics?.batching.batchedOrders ?? 0}</div>
              <div className="kpi-sub">Shared route capacity</div>
            </div>
            <div className="kpi-icon kpi-icon-violet">
              <Layers size={18} />
            </div>
          </div>

          <div className="card kpi-card">
            <div>
              <div className="kpi-label">Delivered</div>
              <div className="kpi-value">{metrics?.orders.DELIVERED ?? 0}</div>
              <div className="kpi-sub">Zero double assignments</div>
            </div>
            <div className="kpi-icon kpi-icon-red">
              <CheckCircle2 size={18} />
            </div>
          </div>
        </section>

        <section className="grid-main">
          <div className="card">
            <div className="card-header">
              <div className="card-title-group">
                <MapPin size={16} color="#e23744" />
                <span className="card-title">Live City Dispatch Map</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  className="btn btn-sm btn-subtle"
                  onClick={() => setFitSignal((n) => n + 1)}
                >
                  <Crosshair size={13} />
                  Fit All
                </button>
                <span className={`live-badge ${connected ? 'online' : 'idle'}`}>
                  <span className="live-dot" />
                  {connected ? 'SSE LIVE' : 'IDLE'}
                </span>
              </div>
            </div>

            <div className="map-wrap">
              <LiveDispatchMap
                orders={filteredOrders}
                riders={riders}
                selectedOrderId={selectedOrderId}
                onSelectOrder={setSelectedOrderId}
                fitSignal={fitSignal}
              />
            </div>

            <div className="legend">
              <div className="legend-items">
                <span>
                  <i className="dot" style={{ background: '#059669' }} /> Free Rider
                </span>
                <span>
                  <i className="dot" style={{ background: '#e23744' }} /> Assigned / En Route
                </span>
                <span>
                  <i className="dot" style={{ background: '#94a3b8' }} /> Offline (&gt;60s)
                </span>
                <span>
                  <i className="dot" style={{ background: '#f59e0b', borderRadius: 3 }} /> Restaurant
                </span>
                <span>
                  <i className="dot" style={{ background: '#0284c7' }} /> Customer Dropoff
                </span>
              </div>
              <span style={{ fontSize: 11, color: '#64748b' }}>
                Click any marker or route to inspect
              </span>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <span className="card-title">Orders ({filteredOrders.length})</span>
            </div>

            <div className="filter-tabs">
              {(['ALL', 'ACTIVE', 'READY', 'DELIVERED'] as OrderFilter[]).map((tab) => (
                <button
                  key={tab}
                  className={`tab-btn ${filter === tab ? 'active' : ''}`}
                  onClick={() => setFilter(tab)}
                >
                  {tab}
                </button>
              ))}
            </div>

            <div className="orders-list">
              {filteredOrders.length === 0 ? (
                <div className="empty-state">
                  No orders in this view yet.
                  <br />
                  Click <strong>Dispatch Live Orders</strong> to watch real-time assignment and rider movement on the map.
                </div>
              ) : (
                filteredOrders.map((o) => (
                  <div
                    key={o.id}
                    className={`order-row ${selectedOrderId === o.id ? 'selected' : ''}`}
                    onClick={() => {
                      setSelectedOrderId(o.id);
                      setAiResult(null);
                    }}
                  >
                    <div className="order-row-top">
                      <span>
                        #{o.id.slice(-6)} · ₹{o.total.toFixed(0)}
                      </span>
                      <div>
                        <span className={`pill pill-${o.status}`}>{o.status}</span>
                        {o.batchId && <span className="pill pill-batch">BATCH</span>}
                      </div>
                    </div>
                    <div className="order-row-meta">
                      <span>
                        ETA: {o.etaMinutes ? `${o.etaMinutes} min` : '—'} · Surge {o.surgeMultiplier}x
                      </span>
                      <span>
                        {o.assignedRiderId ? `Rider ${o.assignedRiderId.slice(-4)}` : 'Unassigned'}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="support-box">
              <div className="card-title-group" style={{ marginBottom: 2 }}>
                <Sparkles size={15} color="#e23744" />
                <span className="card-title">Grounded AI Support</span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                {selectedOrderId
                  ? `Querying live MongoDB tools for order #${selectedOrderId.slice(-6)}`
                  : 'Select an order above to inspect'}
              </div>
              <div className="input-row">
                <input
                  className="input"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="Where is my order and why is it late?"
                />
                <button
                  className="btn btn-primary"
                  onClick={() => void askAiSupport()}
                  disabled={!selectedOrderId || busy}
                >
                  Ask
                </button>
              </div>
              {aiResult && (
                <div className="ai-answer">
                  <div className="ai-meta">
                    <span className="pill pill-READY">{aiResult.delayClassification.reason}</span>
                    <span className="ai-tools">
                      {aiResult.toolCalls.map((t) => t.tool).join(' → ')}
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
            <div className="card-title-group">
              <Activity size={15} color="#059669" />
              <span className="card-title">Realtime Event Bus Stream</span>
            </div>
            {logs.length > 0 && (
              <button className="btn btn-sm btn-subtle" onClick={() => setLogs([])}>
                Clear
              </button>
            )}
          </div>
          <div className="log-feed">
            {logs.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 12 }}>
                Waiting for live SSE events from <code>/api/tracking/live</code>...
              </div>
            ) : (
              logs.map((l) => (
                <div key={l.id} className="log-line">
                  <span className="log-time">[{l.time}]</span>
                  <span className={`log-type ${logTone(l.type)}`}>{l.type}</span>
                  <span>{l.text}</span>
                </div>
              ))
            )}
          </div>
        </section>
      </main>
    </>
  );
}

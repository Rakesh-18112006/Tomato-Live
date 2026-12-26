'use client';

import { useEffect, useRef } from 'react';
import L from 'leaflet';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface MapOrder {
  id: string;
  status: string;
  total: number;
  surgeMultiplier: number;
  assignedRiderId: string | null;
  batchId: string | null;
  etaMinutes: number | null;
  pickupLocation: LatLng | null;
  dropoffLocation: LatLng | null;
}

export interface MapRider {
  id: string;
  name: string;
  isOnline: boolean;
  capacity: number;
  activeOrderCount: number;
  speedKmh?: number;
  lastPingAt?: string | null;
  location: LatLng | null;
}

interface LiveDispatchMapProps {
  orders: MapOrder[];
  riders: MapRider[];
  selectedOrderId: string;
  onSelectOrder: (orderId: string) => void;
  fitSignal: number;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildRiderIcon(rider: MapRider): L.DivIcon {
  const state = !rider.isOnline
    ? 'offline'
    : rider.activeOrderCount > 0
      ? 'busy'
      : 'free';
  return L.divIcon({
    className: 'tl-marker-wrapper',
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    html: `
      <div class="tl-rider-marker tl-rider-${state}">
        ${rider.isOnline ? '<span class="tl-rider-halo"></span>' : ''}
        <span class="tl-rider-core">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="5.5" cy="17.5" r="3.5"/>
            <circle cx="18.5" cy="17.5" r="3.5"/>
            <path d="M15 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm-3 11.5V14l-3-3 4-3 2 3h2"/>
          </svg>
        </span>
      </div>
    `,
  });
}

function buildRestaurantIcon(isSelected: boolean): L.DivIcon {
  return L.divIcon({
    className: 'tl-marker-wrapper',
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    html: `
      <div class="tl-store-marker ${isSelected ? 'selected' : ''}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          <polyline points="9 22 9 12 15 12 15 22"/>
        </svg>
      </div>
    `,
  });
}

function buildDropoffIcon(isSelected: boolean, delivered: boolean): L.DivIcon {
  return L.divIcon({
    className: 'tl-marker-wrapper',
    iconSize: [22, 22],
    iconAnchor: [11, 11],
    html: `
      <div class="tl-dropoff-marker ${delivered ? 'delivered' : ''} ${isSelected ? 'selected' : ''}">
        <span></span>
      </div>
    `,
  });
}

export default function LiveDispatchMap({
  orders,
  riders,
  selectedOrderId,
  onSelectOrder,
  fitSignal,
}: LiveDispatchMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const riderLayerRef = useRef<L.LayerGroup | null>(null);
  const orderLayerRef = useRef<L.LayerGroup | null>(null);
  const riderMarkersRef = useRef<Map<string, L.Marker>>(new Map());
  const hasFittedRef = useRef(false);

  // Initialize Leaflet map with clean daylight CartoDB Voyager street tiles
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [12.9716, 77.5946],
      zoom: 14,
      zoomControl: false,
      attributionControl: true,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    orderLayerRef.current = L.layerGroup().addTo(map);
    riderLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      riderMarkersRef.current.clear();
      map.remove();
      mapRef.current = null;
      riderLayerRef.current = null;
      orderLayerRef.current = null;
    };
  }, []);

  // Helper to fit viewport cleanly to all active points
  const fitToData = () => {
    const map = mapRef.current;
    if (!map) return;
    const pts: Array<[number, number]> = [];
    for (const r of riders) {
      if (r.location) pts.push([r.location.lat, r.location.lng]);
    }
    for (const o of orders) {
      if (o.pickupLocation) pts.push([o.pickupLocation.lat, o.pickupLocation.lng]);
      if (o.dropoffLocation) pts.push([o.dropoffLocation.lat, o.dropoffLocation.lng]);
    }
    if (pts.length === 0) return;
    if (pts.length === 1) {
      map.setView(pts[0], 14, { animate: true });
      return;
    }
    const bounds = L.latLngBounds(pts);
    map.fitBounds(bounds, { padding: [44, 44], maxZoom: 14, animate: true });
  };

  // Manual recenter button trigger
  useEffect(() => {
    if (fitSignal > 0) fitToData();
  }, [fitSignal]);

  // Update order routes, pickup badges & dropoff pins
  useEffect(() => {
    const layer = orderLayerRef.current;
    if (!layer) return;
    layer.clearLayers();

    const activeOrders = orders.filter((o) => o.status !== 'CANCELLED');

    for (const o of activeOrders) {
      if (!o.pickupLocation || !o.dropoffLocation) continue;
      const isSelected = o.id === selectedOrderId;
      const isDelivered = o.status === 'DELIVERED';
      const isBatched = Boolean(o.batchId);

      // Draw smooth street-overlay route line
      const lineColor = isSelected
        ? '#e23744'
        : isBatched
          ? '#d946ef'
          : isDelivered
            ? '#10b981'
            : '#64748b';

      const line = L.polyline(
        [
          [o.pickupLocation.lat, o.pickupLocation.lng],
          [o.dropoffLocation.lat, o.dropoffLocation.lng],
        ],
        {
          color: lineColor,
          weight: isSelected ? 3.5 : isBatched ? 2.5 : 1.75,
          opacity: isSelected ? 0.95 : isDelivered ? 0.35 : 0.65,
          dashArray: isSelected ? '8 7' : isBatched ? undefined : '5 6',
          className: isSelected ? 'tl-route-animated' : '',
        },
      );
      line.on('click', () => onSelectOrder(o.id));
      line.addTo(layer);

      const pickupMarker = L.marker([o.pickupLocation.lat, o.pickupLocation.lng], {
        icon: buildRestaurantIcon(isSelected),
        zIndexOffset: isSelected ? 300 : 100,
      }).bindPopup(
        `<div class="tl-popup">
          <strong>Kitchen Pickup</strong>
          <div>Order #${escapeHtml(o.id.slice(-6))}</div>
          <div>Status: <b>${escapeHtml(o.status)}</b></div>
          <div>Total: ₹${o.total.toFixed(0)} • Surge ${o.surgeMultiplier}x</div>
        </div>`,
      );
      pickupMarker.on('click', () => onSelectOrder(o.id));
      pickupMarker.addTo(layer);

      const dropMarker = L.marker([o.dropoffLocation.lat, o.dropoffLocation.lng], {
        icon: buildDropoffIcon(isSelected, isDelivered),
        zIndexOffset: isSelected ? 320 : 110,
      }).bindPopup(
        `<div class="tl-popup">
          <strong>Customer Dropoff</strong>
          <div>Order #${escapeHtml(o.id.slice(-6))}</div>
          <div>ETA: <b>${o.etaMinutes ? `${o.etaMinutes} min` : '—'}</b></div>
          ${o.batchId ? `<div>Batch: <b>${escapeHtml(o.batchId)}</b></div>` : ''}
        </div>`,
      );
      dropMarker.on('click', () => onSelectOrder(o.id));
      dropMarker.addTo(layer);
    }

    if (!hasFittedRef.current && (orders.length > 0 || riders.length > 0)) {
      hasFittedRef.current = true;
      fitToData();
    }
  }, [orders, selectedOrderId, onSelectOrder]);

  // Smoothly update rider markers in place so they glide across real streets
  useEffect(() => {
    const layer = riderLayerRef.current;
    if (!layer) return;

    const seenIds = new Set<string>();
    const existingMarkers = riderMarkersRef.current;

    const activeRiderIds = new Set(
      orders.filter((o) => o.assignedRiderId && o.status !== 'DELIVERED').map((o) => o.assignedRiderId!),
    );
    // Prioritize online riders & riders on active orders so stale historical riders don't clutter the map
    const visibleRiders = riders.filter((r) => r.isOnline || activeRiderIds.has(r.id));
    const displayRiders = visibleRiders.length > 0 ? visibleRiders : riders.slice(0, 12);

    for (const rider of displayRiders) {
      if (!rider.location) continue;
      seenIds.add(rider.id);

      const popupHtml = `<div class="tl-popup">
        <strong>${escapeHtml(rider.name)}</strong>
        <div>State: <b>${rider.isOnline ? 'ONLINE' : 'OFFLINE'}</b></div>
        <div>Load: <b>${rider.activeOrderCount} / ${rider.capacity}</b> orders</div>
        ${rider.speedKmh ? `<div>Speed: ${Math.round(rider.speedKmh)} km/h</div>` : ''}
        ${
          rider.lastPingAt
            ? `<div class="tl-popup-muted">Ping: ${new Date(rider.lastPingAt).toLocaleTimeString()}</div>`
            : ''
        }
      </div>`;

      const existing = existingMarkers.get(rider.id);
      if (existing) {
        existing.setLatLng([rider.location.lat, rider.location.lng]);
        existing.setIcon(buildRiderIcon(rider));
        existing.setPopupContent(popupHtml);
      } else {
        const marker = L.marker([rider.location.lat, rider.location.lng], {
          icon: buildRiderIcon(rider),
          zIndexOffset: rider.activeOrderCount > 0 ? 500 : 400,
        }).bindPopup(popupHtml);
        marker.addTo(layer);
        existingMarkers.set(rider.id, marker);
      }
    }

    for (const [id, marker] of existingMarkers.entries()) {
      if (!seenIds.has(id)) {
        layer.removeLayer(marker);
        existingMarkers.delete(id);
      }
    }

    if (!hasFittedRef.current && riders.length > 0) {
      hasFittedRef.current = true;
      fitToData();
    }
  }, [riders, orders]);

  return (
    <div
      ref={containerRef}
      style={{ width: '100%', height: '100%', borderRadius: '12px', zIndex: 1 }}
      aria-label="Live City Dispatch Map"
    />
  );
}

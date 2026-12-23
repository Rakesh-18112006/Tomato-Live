import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { eventBus } from '../../utils/eventBus.js';
import {
  estimateEtaMinutes,
  fromGeoPoint,
  haversineDistanceKm,
  toGeoPoint,
  type LatLng,
} from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';
import { Order } from '../orders/order.model.js';
import { Rider } from './rider.model.js';

export interface RiderLocationSnapshot {
  riderId: string;
  lat: number;
  lng: number;
  heading?: number;
  speedKmh?: number;
  recordedAt: Date;
  isOnline: boolean;
}

export interface NearbyRiderCandidate {
  id: string;
  name: string;
  capacity: number;
  activeOrderCount: number;
  activeOrderIds: string[];
  location: LatLng;
  distanceKm: number;
  lastPingAt: Date;
}

type RiderOfflineHook = (riderIds: string[]) => Promise<void>;
let onRidersOfflineHook: RiderOfflineHook | null = null;
export function registerRiderOfflineHook(hook: RiderOfflineHook) {
  onRidersOfflineHook = hook;
}

/**
 * In-memory latest location cache + write-coalescing buffer.
 * Multiple pings from the same rider within RIDER_LOCATION_FLUSH_MS collapse
 * into a single MongoDB bulkWrite operation — keeping DB load flat at scale.
 */
const latestCache = new Map<string, RiderLocationSnapshot>();
const trailCache = new Map<string, Array<{ lat: number; lng: number; at: string }>>();
const dirtyBuffer = new Map<string, RiderLocationSnapshot>();

const MAX_TRAIL_POINTS = 20;
let flushTimer: NodeJS.Timeout | null = null;
let reaperTimer: NodeJS.Timeout | null = null;
let isFlushing = false;

// Optional surge provider for dynamic ETA adjustment on rider movement
let surgeGetter: () => number = () => 1;
export function registerLocationSurgeGetter(fn: () => number) {
  surgeGetter = fn;
}

export function getLatestRiderLocation(riderId: string): RiderLocationSnapshot | null {
  return latestCache.get(riderId) ?? null;
}

export function getRiderTrail(riderId: string): Array<{ lat: number; lng: number; at: string }> {
  return trailCache.get(riderId) ?? [];
}

/**
 * Records a high-frequency rider GPS ping:
 *   1. Updates O(1) in-memory cache + breadcrumb trail.
 *   2. Queues update in coalescing buffer for batched MongoDB bulkWrite.
 *   3. Computes updated ETA and broadcasts live SSE events for active orders.
 */
export async function recordRiderLocationPing(input: {
  riderId: string;
  lat: number;
  lng: number;
  heading?: number;
  speedKmh?: number;
  recordedAt?: Date;
}): Promise<{ snapshot: RiderLocationSnapshot; activeOrdersUpdated: number }> {
  const now = input.recordedAt ?? new Date();
  const snapshot: RiderLocationSnapshot = {
    riderId: input.riderId,
    lat: input.lat,
    lng: input.lng,
    heading: input.heading,
    speedKmh: input.speedKmh,
    recordedAt: now,
    isOnline: true,
  };

  latestCache.set(input.riderId, snapshot);
  dirtyBuffer.set(input.riderId, snapshot);

  // Append to small in-memory breadcrumb trail for live map visualization
  let trail = trailCache.get(input.riderId);
  if (!trail) {
    trail = [];
    trailCache.set(input.riderId, trail);
  }
  trail.push({ lat: input.lat, lng: input.lng, at: now.toISOString() });
  if (trail.length > MAX_TRAIL_POINTS) {
    trail.shift();
  }

  // Broadcast live location + recomputed ETA to every active order assigned to this rider
  const activeOrders = await Order.find({
    assignedRiderId: input.riderId,
    status: { $in: ['READY', 'PICKED_UP'] },
  }).select('_id status pickupLocation dropoffLocation etaMinutes');

  const riderPos: LatLng = { lat: input.lat, lng: input.lng };
  const currentSurge = surgeGetter();
  const speed = input.speedKmh && input.speedKmh > 3 ? input.speedKmh : 24;

  const etaBulkOps: mongoose.AnyBulkWriteOperation[] = [];

  for (const order of activeOrders) {
    const pickup = fromGeoPoint(order.pickupLocation);
    const dropoff = fromGeoPoint(order.dropoffLocation);

    let remainingDistanceKm = 0;
    if (order.status === 'READY' && pickup && dropoff) {
      // Rider -> Restaurant -> Customer
      remainingDistanceKm =
        haversineDistanceKm(riderPos, pickup) + haversineDistanceKm(pickup, dropoff);
    } else if (dropoff) {
      // Rider -> Customer
      remainingDistanceKm = haversineDistanceKm(riderPos, dropoff);
    }

    const etaMinutes = estimateEtaMinutes(remainingDistanceKm, {
      speedKmh: speed,
      surgeMultiplier: currentSurge,
    });
    const estimatedDeliveryAt = new Date(now.getTime() + etaMinutes * 60_000);

    etaBulkOps.push({
      updateOne: {
        filter: { _id: order._id },
        update: { $set: { etaMinutes, estimatedDeliveryAt } },
      },
    });

    eventBus.emitOrderEvent(order._id.toString(), 'order.location', {
      riderId: input.riderId,
      location: riderPos,
      heading: input.heading,
      speedKmh: speed,
      remainingDistanceKm: Number(remainingDistanceKm.toFixed(2)),
      etaMinutes,
      estimatedDeliveryAt: estimatedDeliveryAt.toISOString(),
    });
  }

  if (etaBulkOps.length > 0) {
    await Order.bulkWrite(etaBulkOps, { ordered: false });
  }

  return { snapshot, activeOrdersUpdated: activeOrders.length };
}

/**
 * Flushes all coalesced rider location pings to MongoDB via a single bulkWrite.
 */
export async function flushLocationBuffer(): Promise<number> {
  if (isFlushing || dirtyBuffer.size === 0) return 0;
  isFlushing = true;

  const batch = Array.from(dirtyBuffer.values());
  dirtyBuffer.clear();

  try {
    const ops: mongoose.AnyBulkWriteOperation[] = batch.map((snap) => ({
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(snap.riderId) },
        update: {
          $set: {
            location: toGeoPoint({ lat: snap.lat, lng: snap.lng }),
            lastPingAt: snap.recordedAt,
            isOnline: true,
            ...(snap.heading !== undefined ? { heading: snap.heading } : {}),
            ...(snap.speedKmh !== undefined ? { speedKmh: snap.speedKmh } : {}),
          },
        },
      },
    }));

    await Rider.bulkWrite(ops, { ordered: false });
    return batch.length;
  } catch (err) {
    logger.error('Failed to flush rider location buffer', {
      count: batch.length,
      error: err instanceof Error ? err.message : String(err),
    });
    // Put failed entries back if no newer ping arrived for them
    for (const snap of batch) {
      if (!dirtyBuffer.has(snap.riderId)) {
        dirtyBuffer.set(snap.riderId, snap);
      }
    }
    return 0;
  } finally {
    isFlushing = false;
  }
}

/**
 * Marks riders silent for >= RIDER_OFFLINE_THRESHOLD_SECONDS (default 60s) offline.
 * Returns IDs of riders transitioned offline.
 */
export async function markStaleRidersOffline(
  thresholdSeconds = env.RIDER_OFFLINE_THRESHOLD_SECONDS,
): Promise<string[]> {
  await flushLocationBuffer();

  const cutoff = new Date(Date.now() - thresholdSeconds * 1000);
  const staleRiders = await Rider.find({
    isOnline: true,
    $or: [{ lastPingAt: { $lt: cutoff } }, { lastPingAt: null }],
  })
    .select('_id')
    .lean();

  if (staleRiders.length === 0) return [];

  const staleIds = staleRiders.map((r) => r._id);
  const staleIdStrings = staleIds.map((id) => id.toString());

  await Rider.updateMany(
    { _id: { $in: staleIds }, isOnline: true },
    { $set: { isOnline: false } },
  );

  for (const id of staleIdStrings) {
    const cached = latestCache.get(id);
    if (cached) {
      cached.isOnline = false;
    }
    eventBus.emitRiderEvent(id, 'rider.offline', {
      riderId: id,
      reason: `Silent for more than ${thresholdSeconds}s`,
    });
  }

  if (onRidersOfflineHook) {
    await onRidersOfflineHook(staleIdStrings);
  }

  logger.info('Marked stale riders offline', { count: staleIdStrings.length });
  return staleIdStrings;
}

/**
 * Queries nearest online riders with available capacity using MongoDB 2dsphere $geoNear.
 * Double-checks lastPingAt freshness even between offline reaper ticks.
 */
export async function findNearbyAvailableRiders(options: {
  origin: LatLng;
  radiusKm: number;
  excludeRiderIds?: string[];
  limit?: number;
}): Promise<NearbyRiderCandidate[]> {
  await flushLocationBuffer();

  const freshCutoff = new Date(Date.now() - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000);
  const excludedObjectIds = (options.excludeRiderIds ?? [])
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const pipeline: mongoose.PipelineStage[] = [
    {
      $geoNear: {
        near: toGeoPoint(options.origin),
        distanceField: 'distanceMeters',
        maxDistance: options.radiusKm * 1000,
        spherical: true,
        query: {
          isOnline: true,
          lastPingAt: { $gte: freshCutoff },
          $expr: { $lt: ['$activeOrderCount', '$capacity'] },
          ...(excludedObjectIds.length > 0 ? { _id: { $nin: excludedObjectIds } } : {}),
        },
      },
    },
    { $limit: options.limit ?? 20 },
  ];

  const rows = await Rider.aggregate(pipeline);

  return rows.map((row) => ({
    id: row._id.toString(),
    name: row.name,
    capacity: row.capacity,
    activeOrderCount: row.activeOrderCount,
    activeOrderIds: (row.activeOrderIds ?? []).map((id: mongoose.Types.ObjectId) => id.toString()),
    location: fromGeoPoint(row.location) ?? options.origin,
    distanceKm: Number(((row.distanceMeters ?? 0) / 1000).toFixed(3)),
    lastPingAt: row.lastPingAt,
  }));
}

export function startLocationWorkers() {
  if (!flushTimer) {
    flushTimer = setInterval(() => {
      void flushLocationBuffer();
    }, env.RIDER_LOCATION_FLUSH_MS);
    flushTimer.unref();
  }

  if (!reaperTimer) {
    reaperTimer = setInterval(() => {
      void markStaleRidersOffline().catch((err) => {
        logger.error('Offline reaper error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, env.OFFLINE_SWEEP_INTERVAL_MS);
    reaperTimer.unref();
  }
}

export async function stopLocationWorkers() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  await flushLocationBuffer();
}

export function clearLocationCaches() {
  latestCache.clear();
  trailCache.clear();
  dirtyBuffer.clear();
}

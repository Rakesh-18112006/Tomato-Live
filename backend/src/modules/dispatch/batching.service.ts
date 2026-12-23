import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import {
  bearingDegrees,
  fromGeoPoint,
  haversineDistanceKm,
  type LatLng,
} from '../../utils/geo.js';
import { Order, type IOrder } from '../orders/order.model.js';
import type { NearbyRiderCandidate } from '../riders/location.store.js';

export interface ScoredCandidate {
  rider: NearbyRiderCandidate;
  score: number; // Lower is better
  isBatched: boolean;
  batchId: string | null;
  batchReason?: string;
}

function angularDifference(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Evaluates whether a new READY order can be cleanly batched onto an existing
 * rider's route (up to DISPATCH_MAX_BATCH_SIZE orders per route — BONUS feature).
 */
export async function findBatchCompatibility(
  newOrder: IOrder,
  candidate: NearbyRiderCandidate,
): Promise<{ compatible: boolean; batchId: string | null; reason?: string }> {
  if (candidate.activeOrderCount === 0) {
    return { compatible: false, batchId: null };
  }
  if (candidate.activeOrderCount >= Math.min(candidate.capacity, env.DISPATCH_MAX_BATCH_SIZE)) {
    return { compatible: false, batchId: null };
  }

  const newPickup = fromGeoPoint(newOrder.pickupLocation);
  const newDropoff = fromGeoPoint(newOrder.dropoffLocation);
  if (!newPickup || !newDropoff) return { compatible: false, batchId: null };

  const activeOrders = await Order.find({
    _id: { $in: candidate.activeOrderIds },
    status: { $in: ['READY', 'PICKED_UP'] },
  }).lean();

  const newBearing = bearingDegrees(newPickup, newDropoff);

  for (const existing of activeOrders) {
    const exPickup = fromGeoPoint(existing.pickupLocation);
    const exDropoff = fromGeoPoint(existing.dropoffLocation);
    if (!exPickup || !exDropoff) continue;

    const pickupGapKm = haversineDistanceKm(exPickup, newPickup);
    const dropoffGapKm = haversineDistanceKm(exDropoff, newDropoff);
    const exBearing = bearingDegrees(exPickup, exDropoff);
    const bearingDiff = angularDifference(exBearing, newBearing);

    const samePickupZone = pickupGapKm <= env.BATCH_MAX_RESTAURANT_DISTANCE_KM;
    const sameCorridor = dropoffGapKm <= env.BATCH_MAX_DROPOFF_DISTANCE_KM || bearingDiff <= 65;

    if (samePickupZone && sameCorridor) {
      const batchId = existing.batchId ?? `batch_${crypto.randomBytes(4).toString('hex')}`;
      // Tag existing order lazily on batching proposal only when accepted; return proposed batchId
      return {
        compatible: true,
        batchId,
        reason: `Pickup ${pickupGapKm.toFixed(2)}km apart, dropoff ${dropoffGapKm.toFixed(2)}km apart, bearing diff ${bearingDiff.toFixed(0)}°`,
      };
    }
  }

  return { compatible: false, batchId: null };
}

/**
 * Ranks candidate riders using distance, batching efficiency, and surge awareness.
 */
export async function rankRiderCandidates(
  order: IOrder,
  candidates: NearbyRiderCandidate[],
  surgeMultiplier: number,
): Promise<ScoredCandidate[]> {
  const scored: ScoredCandidate[] = [];

  for (const rider of candidates) {
    let score = rider.distanceKm;
    let isBatched = false;
    let batchId: string | null = null;
    let batchReason: string | undefined;

    if (rider.activeOrderCount > 0) {
      const batchCheck = await findBatchCompatibility(order, rider);
      if (batchCheck.compatible) {
        isBatched = true;
        batchId = batchCheck.batchId;
        batchReason = batchCheck.reason;
        // During normal demand slightly prefer fresh idle riders; during surge strongly reward batching!
        score += surgeMultiplier >= 1.2 ? -0.4 : 0.6;
      } else {
        // Incompatible route for an already-busy rider: penalize heavily so we prefer free or compatible riders
        score += 5.0;
      }
    } else if (surgeMultiplier >= 1.4 && rider.capacity >= 2) {
      // During peak surge, slightly favor multi-capacity riders who can absorb a follow-up batch order
      score -= 0.15;
    }

    scored.push({ rider, score, isBatched, batchId, batchReason });
  }

  scored.sort((a, b) => a.score - b.score || a.rider.distanceKm - b.rider.distanceKm);
  return scored;
}

export function isSameOrderCorridor(a: LatLng, b: LatLng, maxKm: number): boolean {
  return haversineDistanceKm(a, b) <= maxKm;
}

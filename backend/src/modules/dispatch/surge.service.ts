import { env } from '../../config/env.js';
import { Order } from '../orders/order.model.js';
import { Rider } from '../riders/rider.model.js';

export interface SurgeSnapshot {
  multiplier: number;
  level: 'NORMAL' | 'ELEVATED' | 'HIGH' | 'PEAK';
  unassignedReadyOrders: number;
  availableRiderSlots: number;
  demandSupplyRatio: number;
  computedAt: string;
}

let cachedSnapshot: SurgeSnapshot = {
  multiplier: 1,
  level: 'NORMAL',
  unassignedReadyOrders: 0,
  availableRiderSlots: 0,
  demandSupplyRatio: 0,
  computedAt: new Date(0).toISOString(),
};

let lastComputedMs = 0;
const CACHE_TTL_MS = 2000;

export function getCachedSurgeMultiplier(): number {
  return cachedSnapshot.multiplier;
}

/**
 * Computes real-time surge multiplier based on unassigned READY orders
 * vs available rider capacity slots across online riders (BONUS feature).
 */
export async function computeSurgeSnapshot(force = false): Promise<SurgeSnapshot> {
  const now = Date.now();
  if (!force && now - lastComputedMs < CACHE_TTL_MS) {
    return cachedSnapshot;
  }

  const freshCutoff = new Date(now - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000);

  const [unassignedReadyOrders, riderAgg] = await Promise.all([
    Order.countDocuments({ status: 'READY', assignedRiderId: null }),
    Rider.aggregate([
      {
        $match: {
          isOnline: true,
          lastPingAt: { $gte: freshCutoff },
        },
      },
      {
        $project: {
          freeSlots: { $max: [0, { $subtract: ['$capacity', '$activeOrderCount'] }] },
        },
      },
      {
        $group: {
          _id: null,
          totalFreeSlots: { $sum: '$freeSlots' },
        },
      },
    ]),
  ]);

  const availableRiderSlots = riderAgg[0]?.totalFreeSlots ?? 0;
  const ratio =
    availableRiderSlots > 0
      ? unassignedReadyOrders / availableRiderSlots
      : unassignedReadyOrders > 0
        ? 3.0
        : 0;

  let multiplier = 1.0;
  let level: SurgeSnapshot['level'] = 'NORMAL';

  if (ratio >= 2.0) {
    multiplier = 1.75;
    level = 'PEAK';
  } else if (ratio >= 1.25) {
    multiplier = 1.4;
    level = 'HIGH';
  } else if (ratio >= 0.75) {
    multiplier = 1.2;
    level = 'ELEVATED';
  }

  cachedSnapshot = {
    multiplier,
    level,
    unassignedReadyOrders,
    availableRiderSlots,
    demandSupplyRatio: Number(ratio.toFixed(2)),
    computedAt: new Date(now).toISOString(),
  };
  lastComputedMs = now;

  return cachedSnapshot;
}

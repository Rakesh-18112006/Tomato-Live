import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { fromGeoPoint, haversineDistanceKm } from '../../utils/geo.js';
import { DispatchOffer } from '../dispatch/dispatchOffer.model.js';
import { Order } from '../orders/order.model.js';
import { getLatestRiderLocation } from '../riders/location.store.js';
import { Rider } from '../riders/rider.model.js';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'PAYMENT_FAILED'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFER_TIMEOUT_CHURN'
  | 'RIDER_OFFLINE'
  | 'RIDER_EN_ROUTE_DELAY'
  | 'HIGH_SURGE_DEMAND'
  | 'CANCELLED'
  | 'DELIVERED';

export interface DelayClassification {
  reason: DelayReasonCode;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  isLate: boolean;
  delayMinutes: number;
  summary: string;
  evidence: string[];
  recommendedAction: string;
}

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export async function toolGetOrder(orderId: string) {
  if (!mongoose.isValidObjectId(orderId)) {
    return { found: false, error: `Invalid order id: ${orderId}` };
  }
  const order = await Order.findById(orderId).lean();
  if (!order) {
    return { found: false, error: `Order ${orderId} does not exist` };
  }

  return {
    found: true,
    id: order._id.toString(),
    status: order.status,
    paymentStatus: order.paymentStatus,
    total: Number(order.total.toFixed(2)),
    surgeMultiplier: order.surgeMultiplier,
    batchId: order.batchId,
    assignedRiderId: order.assignedRiderId ? order.assignedRiderId.toString() : null,
    etaMinutes: order.etaMinutes,
    estimatedDeliveryAt: order.estimatedDeliveryAt?.toISOString() ?? null,
    promisedPrepMinutes: order.promisedPrepMinutes,
    dispatchAttempts: order.dispatchAttempts,
    lastDispatchError: order.lastDispatchError,
    placedAt: order.placedAt.toISOString(),
    acceptedAt: order.acceptedAt?.toISOString() ?? null,
    readyAt: order.readyAt?.toISOString() ?? null,
    assignedAt: order.assignedAt?.toISOString() ?? null,
    pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    cancellationReason: order.cancellationReason,
    dropoffLocation: fromGeoPoint(order.dropoffLocation),
    pickupLocation: fromGeoPoint(order.pickupLocation),
  };
}

export async function toolGetOrderEvents(orderId: string) {
  if (!mongoose.isValidObjectId(orderId)) {
    return { found: false, events: [], offers: [] };
  }
  const [order, offers] = await Promise.all([
    Order.findById(orderId).select('statusHistory').lean(),
    DispatchOffer.find({ orderId }).sort({ createdAt: 1 }).lean(),
  ]);

  if (!order) {
    return { found: false, events: [], offers: [] };
  }

  return {
    found: true,
    events: (order.statusHistory ?? []).map((h) => ({
      status: h.status,
      at: new Date(h.at).toISOString(),
      actorRole: h.actorRole ?? 'system',
      note: h.note ?? null,
    })),
    offers: offers.map((o) => ({
      offerId: o._id.toString(),
      riderId: o.riderId.toString(),
      status: o.status,
      attempt: o.attempt,
      distanceKm: o.distanceKm,
      isBatched: o.isBatched,
      expiresAt: o.expiresAt.toISOString(),
      respondedAt: o.respondedAt?.toISOString() ?? null,
    })),
  };
}

export async function toolGetRiderLocation(riderId: string) {
  if (!mongoose.isValidObjectId(riderId)) {
    return { found: false, error: `Invalid rider id: ${riderId}` };
  }
  const rider = await Rider.findById(riderId)
    .select('name isOnline location heading speedKmh lastPingAt activeOrderCount capacity')
    .lean();

  if (!rider) {
    return { found: false, error: `Rider ${riderId} not found` };
  }

  const cached = getLatestRiderLocation(riderId);
  const lastPingAt = cached?.recordedAt ?? rider.lastPingAt;
  const silentSeconds = lastPingAt
    ? Math.max(0, Math.round((Date.now() - new Date(lastPingAt).getTime()) / 1000))
    : null;

  return {
    found: true,
    riderId,
    name: rider.name,
    isOnline: cached ? cached.isOnline : rider.isOnline,
    location: cached ? { lat: cached.lat, lng: cached.lng } : fromGeoPoint(rider.location),
    speedKmh: cached?.speedKmh ?? rider.speedKmh ?? null,
    heading: cached?.heading ?? rider.heading ?? null,
    lastPingAt: lastPingAt ? new Date(lastPingAt).toISOString() : null,
    silentSeconds,
    activeOrderCount: rider.activeOrderCount,
    capacity: rider.capacity,
  };
}

/**
 * Deterministic ops delay reason classifier driven purely by persisted facts.
 */
export async function toolClassifyDelay(orderId: string): Promise<DelayClassification> {
  const order = await Order.findById(orderId).lean();
  if (!order) {
    return {
      reason: 'NO_RIDER_AVAILABLE',
      severity: 'HIGH',
      isLate: false,
      delayMinutes: 0,
      summary: `Order ${orderId} was not found.`,
      evidence: ['No matching order record exists in MongoDB.'],
      recommendedAction: 'Verify the order ID with the customer.',
    };
  }

  const now = Date.now();
  const evidence: string[] = [];

  if (order.status === 'CANCELLED') {
    return {
      reason: 'CANCELLED',
      severity: 'LOW',
      isLate: false,
      delayMinutes: 0,
      summary: `Order was cancelled${order.cancellationReason ? `: ${order.cancellationReason}` : '.'}`,
      evidence: [`Current status is CANCELLED.`],
      recommendedAction: 'No dispatch action needed; confirm refund if payment succeeded.',
    };
  }

  if (order.status === 'DELIVERED') {
    const promised = order.estimatedDeliveryAt?.getTime() ?? null;
    const delivered = order.deliveredAt?.getTime() ?? now;
    const delayMin = promised ? Math.max(0, Math.round((delivered - promised) / 60_000)) : 0;
    return {
      reason: 'DELIVERED',
      severity: delayMin > 10 ? 'MEDIUM' : 'LOW',
      isLate: delayMin > 0,
      delayMinutes: delayMin,
      summary:
        delayMin > 0
          ? `Order was delivered ${delayMin} minute(s) after the estimated delivery time.`
          : 'Order was delivered on time.',
      evidence: [
        `Status is DELIVERED at ${order.deliveredAt?.toISOString() ?? 'unknown'}.`,
      ],
      recommendedAction: delayMin > 10 ? 'Review route timing for SLA reporting.' : 'No action required.',
    };
  }

  const etaMs = order.estimatedDeliveryAt?.getTime();
  const delayMinutes = etaMs && now > etaMs ? Math.round((now - etaMs) / 60_000) : 0;

  if (order.status === 'PLACED') {
    if (order.paymentStatus === 'FAILED') {
      return {
        reason: 'PAYMENT_FAILED',
        severity: 'HIGH',
        isLate: true,
        delayMinutes,
        summary: 'Order has not been accepted because payment failed.',
        evidence: [`paymentStatus is FAILED`, `order status remains PLACED`],
        recommendedAction: 'Prompt customer to retry payment.',
      };
    }
    const waitingMin = Math.round((now - order.placedAt.getTime()) / 60_000);
    return {
      reason: 'PAYMENT_PENDING',
      severity: waitingMin >= 3 ? 'MEDIUM' : 'LOW',
      isLate: waitingMin >= 3,
      delayMinutes: Math.max(delayMinutes, waitingMin),
      summary: `Order is still PLACED waiting for payment confirmation (${waitingMin} min elapsed).`,
      evidence: [`paymentStatus is ${order.paymentStatus}`, `placedAt: ${order.placedAt.toISOString()}`],
      recommendedAction: 'Verify payment webhook delivery or prompt customer to complete payment.',
    };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedAtMs = (order.acceptedAt ?? order.placedAt).getTime();
    const prepElapsedMin = Math.round((now - acceptedAtMs) / 60_000);
    const promised = order.promisedPrepMinutes ?? 15;
    if (prepElapsedMin > promised) {
      return {
        reason: 'RESTAURANT_PREP_DELAY',
        severity: prepElapsedMin - promised > 10 ? 'HIGH' : 'MEDIUM',
        isLate: true,
        delayMinutes: Math.max(delayMinutes, prepElapsedMin - promised),
        summary: `Kitchen preparation has exceeded the promised ${promised} min window (${prepElapsedMin} min elapsed).`,
        evidence: [
          `status is ACCEPTED`,
          `prepElapsed=${prepElapsedMin}m vs promisedPrepMinutes=${promised}m`,
        ],
        recommendedAction: 'Alert restaurant kitchen to expedite order preparation.',
      };
    }
    return {
      reason: 'ON_TIME',
      severity: 'LOW',
      isLate: false,
      delayMinutes: 0,
      summary: `Order is being prepared at the restaurant (${prepElapsedMin}/${promised} min).`,
      evidence: [`status is ACCEPTED`, `within promised prep time (${promised}m)`],
      recommendedAction: 'Continue monitoring kitchen SLA.',
    };
  }

  if (order.status === 'READY' && !order.assignedRiderId) {
    const offers = await DispatchOffer.find({ orderId: order._id }).lean();
    const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const declinedCount = offers.filter((o) => o.status === 'DECLINED').length;
    const pendingCount = offers.filter((o) => o.status === 'PENDING').length;
    const readyWaitMin = Math.round((now - (order.readyAt ?? order.updatedAt).getTime()) / 60_000);

    if (expiredCount > 0 || declinedCount > 0) {
      return {
        reason: 'OFFER_TIMEOUT_CHURN',
        severity: 'HIGH',
        isLate: true,
        delayMinutes: Math.max(delayMinutes, readyWaitMin),
        summary: `Order is READY and unassigned because ${expiredCount} offer(s) expired and ${declinedCount} were declined.`,
        evidence: [
          `status=READY, assignedRiderId=null`,
          `expiredOffers=${expiredCount}, declinedOffers=${declinedCount}, pendingOffers=${pendingCount}`,
        ],
        recommendedAction: 'Expand dispatch radius or offer surge incentive to nearby riders.',
      };
    }

    if (order.lastDispatchError || readyWaitMin >= 2) {
      return {
        reason: 'NO_RIDER_AVAILABLE',
        severity: 'HIGH',
        isLate: true,
        delayMinutes: Math.max(delayMinutes, readyWaitMin),
        summary: `Order is READY and waiting for an available rider (${order.lastDispatchError ?? `${readyWaitMin} min waiting`}).`,
        evidence: [
          `status=READY, assignedRiderId=null`,
          `dispatchAttempts=${order.dispatchAttempts}`,
          ...(order.lastDispatchError ? [`lastDispatchError=${order.lastDispatchError}`] : []),
        ],
        recommendedAction: 'Rebalance fleet or enable batching with nearby orders.',
      };
    }

    return {
      reason: 'ON_TIME',
      severity: 'LOW',
      isLate: false,
      delayMinutes: 0,
      summary: `Order is READY and dispatch is actively offering it to a nearby rider.`,
      evidence: [`pendingOffers=${pendingCount}`, `dispatchAttempts=${order.dispatchAttempts}`],
      recommendedAction: 'Allow current 30s offer window to complete.',
    };
  }

  // Assigned rider exists (READY with rider or PICKED_UP)
  if (order.assignedRiderId) {
    const riderLoc = await toolGetRiderLocation(order.assignedRiderId.toString());
    if (riderLoc.found && !riderLoc.isOnline) {
      return {
        reason: 'RIDER_OFFLINE',
        severity: 'HIGH',
        isLate: true,
        delayMinutes: Math.max(delayMinutes, 5),
        summary: `Assigned rider (${riderLoc.name}) appears offline (silent for ${riderLoc.silentSeconds ?? '60+'}s).`,
        evidence: [
          `riderId=${order.assignedRiderId.toString()}`,
          `isOnline=false, silentSeconds=${riderLoc.silentSeconds}`,
          `threshold=${env.RIDER_OFFLINE_THRESHOLD_SECONDS}s`,
        ],
        recommendedAction: 'Contact rider immediately; consider manual reassignment if unreachable.',
      };
    }

    if (riderLoc.found && riderLoc.location) {
      const dropoff = fromGeoPoint(order.dropoffLocation);
      if (dropoff) {
        const kmLeft = haversineDistanceKm(riderLoc.location, dropoff);
        evidence.push(`rider distance to dropoff: ${kmLeft.toFixed(2)} km`);
      }
    }

    if (order.surgeMultiplier >= 1.25 && delayMinutes > 0) {
      return {
        reason: 'HIGH_SURGE_DEMAND',
        severity: 'MEDIUM',
        isLate: true,
        delayMinutes,
        summary: `Order is running ${delayMinutes} min late due to high surge demand (${order.surgeMultiplier}x) and road load.`,
        evidence: [`surgeMultiplier=${order.surgeMultiplier}`, ...evidence],
        recommendedAction: 'Notify customer with updated ETA.',
      };
    }

    if (delayMinutes > 0) {
      return {
        reason: 'RIDER_EN_ROUTE_DELAY',
        severity: delayMinutes > 10 ? 'HIGH' : 'MEDIUM',
        isLate: true,
        delayMinutes,
        summary: `Assigned rider is online and en route, running ${delayMinutes} min behind original ETA.`,
        evidence: [`status=${order.status}`, `etaMinutes=${order.etaMinutes}`, ...evidence],
        recommendedAction: 'Share live tracking link and monitor next GPS ping.',
      };
    }
  }

  return {
    reason: 'ON_TIME',
    severity: 'LOW',
    isLate: false,
    delayMinutes: 0,
    summary: `Order is progressing normally in status ${order.status} with ETA ${order.etaMinutes ?? 'calculating'} min.`,
    evidence: [`status=${order.status}`, `etaMinutes=${order.etaMinutes}`],
    recommendedAction: 'No action needed.',
  };
}

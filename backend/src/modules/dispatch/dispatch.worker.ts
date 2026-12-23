import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { Errors } from '../../utils/errors.js';
import { eventBus } from '../../utils/eventBus.js';
import { estimateEtaMinutes, fromGeoPoint, haversineDistanceKm } from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';
import { Order } from '../orders/order.model.js';
import { findNearbyAvailableRiders } from '../riders/location.store.js';
import { Rider } from '../riders/rider.model.js';
import { rankRiderCandidates } from './batching.service.js';
import { DispatchJob, type IDispatchJob } from './dispatchJob.model.js';
import { DispatchOffer, type IDispatchOffer } from './dispatchOffer.model.js';
import { computeSurgeSnapshot } from './surge.service.js';

const WORKER_ID = `worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
const LEASE_MS = 10_000;

let workerTimer: NodeJS.Timeout | null = null;
let isTickRunning = false;

/**
 * Enqueues an async dispatch job for a READY order.
 * Dispatch NEVER executes inside the HTTP request handler.
 */
export async function enqueueDispatchJob(
  orderId: string,
  delayMs = 0,
): Promise<IDispatchJob> {
  const runAt = new Date(Date.now() + delayMs);
  return DispatchJob.create({
    type: 'DISPATCH_ORDER',
    orderId: new mongoose.Types.ObjectId(orderId),
    status: 'QUEUED',
    runAt,
  });
}

async function enqueueOfferTimeoutCheck(
  orderId: string,
  offerId: string,
  expiresAt: Date,
): Promise<void> {
  await DispatchJob.create({
    type: 'CHECK_OFFER_TIMEOUT',
    orderId: new mongoose.Types.ObjectId(orderId),
    offerId: new mongoose.Types.ObjectId(offerId),
    status: 'QUEUED',
    runAt: expiresAt,
  });
}

/**
 * Cancels any pending offer for a cancelled order so riders don't see stale offers.
 */
export async function cancelPendingOffersForOrder(orderId: string): Promise<void> {
  await DispatchOffer.updateMany(
    { orderId: new mongoose.Types.ObjectId(orderId), status: 'PENDING' },
    { $set: { status: 'CANCELLED', respondedAt: new Date() } },
  );
  await DispatchJob.updateMany(
    { orderId: new mongoose.Types.ObjectId(orderId), status: 'QUEUED' },
    { $set: { status: 'COMPLETED' } },
  );
}

/**
 * Expires pending offers held by riders who just went offline (>60s silent)
 * and immediately re-enqueues dispatch for those orders.
 */
export async function expireOffersForOfflineRiders(offlineRiderIds: string[]): Promise<void> {
  if (offlineRiderIds.length === 0) return;

  const objectIds = offlineRiderIds
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const staleOffers = await DispatchOffer.find({
    riderId: { $in: objectIds },
    status: 'PENDING',
  });

  for (const offer of staleOffers) {
    const expired = await DispatchOffer.findOneAndUpdate(
      { _id: offer._id, status: 'PENDING' },
      { $set: { status: 'EXPIRED', respondedAt: new Date() } },
      { new: true },
    );
    if (expired) {
      await Order.updateOne(
        { _id: offer.orderId, activeOfferId: offer._id },
        { $set: { activeOfferId: null } },
      );
      await enqueueDispatchJob(offer.orderId.toString(), 50);
    }
  }
}

/**
 * Processes a DISPATCH_ORDER job:
 *   1. Verifies the order is still READY and unassigned.
 *   2. Skips if a non-expired PENDING offer already exists.
 *   3. Queries nearest online riders with spare capacity (widening radius on retries).
 *   4. Scores riders with batching & surge awareness.
 *   5. Creates a single PENDING offer (enforced by unique partial index!) expiring in 30s.
 */
async function handleDispatchOrderJob(job: IDispatchJob): Promise<void> {
  const order = await Order.findById(job.orderId);
  if (!order || order.status !== 'READY' || order.assignedRiderId) {
    return; // Order already assigned, delivered, or cancelled — no-op
  }

  const now = new Date();
  const existingPending = await DispatchOffer.findOne({
    orderId: order._id,
    status: 'PENDING',
  });

  if (existingPending) {
    if (existingPending.expiresAt > now) {
      return; // Already has a live offer awaiting rider response
    }
    // Stale offer slipped past timeout — expire it cleanly before dispatching next rider
    await DispatchOffer.findOneAndUpdate(
      { _id: existingPending._id, status: 'PENDING' },
      { $set: { status: 'EXPIRED', respondedAt: now } },
    );
    await Order.updateOne(
      { _id: order._id, activeOfferId: existingPending._id },
      { $set: { activeOfferId: null } },
    );
  }

  // Riders who already declined or timed out for this order won't be spammed immediately
  const previousOffers = await DispatchOffer.find({
    orderId: order._id,
    status: { $in: ['DECLINED', 'EXPIRED'] },
  })
    .select('riderId')
    .lean();
  const excludedRiderIds = previousOffers.map((o) => o.riderId.toString());

  const origin = fromGeoPoint(order.pickupLocation);
  if (!origin) return;

  // Widen search radius progressively across retries
  const attemptNum = order.dispatchAttempts + 1;
  const radiusKm = Math.min(
    env.DISPATCH_MAX_RADIUS_KM,
    env.DISPATCH_RADIUS_KM + Math.max(0, attemptNum - 1) * 3,
  );

  let candidates = await findNearbyAvailableRiders({
    origin,
    radiusKm,
    excludeRiderIds: excludedRiderIds,
    limit: 20,
  });

  // If every nearby rider timed out once, allow retrying them after widening radius
  if (candidates.length === 0 && excludedRiderIds.length > 0) {
    candidates = await findNearbyAvailableRiders({
      origin,
      radiusKm: env.DISPATCH_MAX_RADIUS_KM,
      excludeRiderIds: [],
      limit: 20,
    });
  }

  if (candidates.length === 0) {
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          dispatchAttempts: attemptNum,
          lastDispatchError: `No available riders within ${radiusKm}km`,
        },
      },
    );
    // Retry automatically in 1.5s if below max retry budget
    if (job.attempts < job.maxAttempts) {
      await enqueueDispatchJob(order._id.toString(), 1500);
    }
    return;
  }

  const surge = await computeSurgeSnapshot();
  const ranked = await rankRiderCandidates(order, candidates, surge.multiplier);
  const chosen = ranked[0];
  const expiresAt = new Date(Date.now() + env.DISPATCH_OFFER_TIMEOUT_SECONDS * 1000);

  let offer: IDispatchOffer;
  try {
    offer = await DispatchOffer.create({
      orderId: order._id,
      riderId: new mongoose.Types.ObjectId(chosen.rider.id),
      status: 'PENDING',
      attempt: attemptNum,
      distanceKm: chosen.rider.distanceKm,
      surgeMultiplier: surge.multiplier,
      isBatched: chosen.isBatched,
      batchId: chosen.batchId,
      expiresAt,
    });
  } catch (err: unknown) {
    // Unique partial index prevented duplicate PENDING offer under parallel worker race
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: number }).code === 11000
    ) {
      return;
    }
    throw err;
  }

  await Order.updateOne(
    { _id: order._id, status: 'READY', assignedRiderId: null },
    {
      $set: {
        activeOfferId: offer._id,
        dispatchAttempts: attemptNum,
        lastDispatchError: null,
      },
    },
  );

  await enqueueOfferTimeoutCheck(order._id.toString(), offer._id.toString(), expiresAt);

  eventBus.emitOrderEvent(order._id.toString(), 'order.offer', {
    offerId: offer._id.toString(),
    riderId: chosen.rider.id,
    distanceKm: chosen.rider.distanceKm,
    isBatched: chosen.isBatched,
    batchId: chosen.batchId,
    surgeMultiplier: surge.multiplier,
    expiresAt: expiresAt.toISOString(),
  });

  logger.info('Created dispatch offer', {
    orderId: order._id.toString(),
    offerId: offer._id.toString(),
    riderId: chosen.rider.id,
    distanceKm: chosen.rider.distanceKm,
    isBatched: chosen.isBatched,
    surgeMultiplier: surge.multiplier,
  });
}

/**
 * Processes a CHECK_OFFER_TIMEOUT job:
 * Atomically expires the offer if it's still PENDING and re-enqueues dispatch.
 */
async function handleOfferTimeoutJob(job: IDispatchJob): Promise<void> {
  if (!job.offerId) return;

  const expired = await DispatchOffer.findOneAndUpdate(
    {
      _id: job.offerId,
      status: 'PENDING',
      expiresAt: { $lte: new Date() },
    },
    { $set: { status: 'EXPIRED', respondedAt: new Date() } },
    { new: true },
  );

  if (!expired) return; // Already accepted, declined, or cancelled

  await Order.updateOne(
    { _id: expired.orderId, activeOfferId: expired._id },
    { $set: { activeOfferId: null } },
  );

  logger.info('Dispatch offer expired, moving to next rider', {
    orderId: expired.orderId.toString(),
    offerId: expired._id.toString(),
    riderId: expired.riderId.toString(),
  });

  await enqueueDispatchJob(expired.orderId.toString(), 50);
}

/**
 * 3-Phase Atomic CAS Offer Acceptance with Rollback Compensation.
 * Mathematically guarantees:
 *   - ZERO double assignments (one order -> at most one rider)
 *   - ZERO capacity violations (rider.activeOrderCount <= rider.capacity)
 *   - ZERO post-timeout accepts (offer.expiresAt > now)
 */
export async function acceptDispatchOffer(
  riderId: string,
  offerId: string,
): Promise<{
  offerId: string;
  orderId: string;
  riderId: string;
  status: 'ACCEPTED';
  isBatched: boolean;
  batchId: string | null;
  etaMinutes: number | null;
}> {
  if (!mongoose.isValidObjectId(offerId)) {
    throw Errors.badRequest('Invalid offerId');
  }

  const now = new Date();

  // Phase 1: Atomically claim the offer ONLY if PENDING, belongs to this rider, and NOT expired
  const offer = await DispatchOffer.findOneAndUpdate(
    {
      _id: offerId,
      riderId: new mongoose.Types.ObjectId(riderId),
      status: 'PENDING',
      expiresAt: { $gt: now },
    },
    { $set: { status: 'ACCEPTED', respondedAt: now } },
    { new: true },
  );

  if (!offer) {
    // Provide a precise, helpful error code explaining why acceptance failed
    const existing = await DispatchOffer.findById(offerId).lean();
    if (!existing) {
      throw Errors.notFound(`Offer ${offerId} not found`);
    }
    if (existing.riderId.toString() !== riderId) {
      throw Errors.forbidden('This offer does not belong to you');
    }
    if (existing.status === 'EXPIRED' || (existing.status === 'PENDING' && existing.expiresAt <= now)) {
      // Lazily mark expired & re-enqueue if still PENDING past deadline
      if (existing.status === 'PENDING') {
        await DispatchOffer.updateOne(
          { _id: existing._id, status: 'PENDING' },
          { $set: { status: 'EXPIRED', respondedAt: now } },
        );
        await Order.updateOne(
          { _id: existing.orderId, activeOfferId: existing._id },
          { $set: { activeOfferId: null } },
        );
        await enqueueDispatchJob(existing.orderId.toString(), 50);
      }
      throw Errors.gone('OFFER_EXPIRED', 'Offer acceptance window (30s) has expired');
    }
    if (existing.status === 'ACCEPTED') {
      throw Errors.conflict('OFFER_ALREADY_ACCEPTED', 'This offer has already been accepted');
    }
    throw Errors.conflict('OFFER_NOT_PENDING', `Offer is no longer active (status: ${existing.status})`);
  }

  // Phase 2: Atomically claim 1 slot of rider capacity
  const rider = await Rider.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(riderId),
      isOnline: true,
      $expr: { $lt: ['$activeOrderCount', '$capacity'] },
    },
    {
      $inc: { activeOrderCount: 1 },
      $addToSet: { activeOrderIds: offer.orderId },
    },
    { new: true },
  );

  if (!rider) {
    // Compensate Phase 1
    await DispatchOffer.updateOne({ _id: offer._id }, { $set: { status: 'CANCELLED' } });
    await Order.updateOne(
      { _id: offer.orderId, activeOfferId: offer._id },
      { $set: { activeOfferId: null } },
    );
    await enqueueDispatchJob(offer.orderId.toString(), 50);

    const rDoc = await Rider.findById(riderId).lean();
    if (rDoc && !rDoc.isOnline) {
      throw Errors.conflict('RIDER_OFFLINE', 'Cannot accept offer while rider is offline');
    }
    throw Errors.conflict(
      'RIDER_AT_CAPACITY',
      'Rider has reached maximum concurrent order capacity',
      rDoc ? { activeOrderCount: rDoc.activeOrderCount, capacity: rDoc.capacity } : undefined,
    );
  }

  // Phase 3: Atomically assign the order ONLY if still READY and unassigned
  const order = await Order.findOneAndUpdate(
    {
      _id: offer.orderId,
      status: 'READY',
      assignedRiderId: null,
    },
    {
      $set: {
        assignedRiderId: new mongoose.Types.ObjectId(riderId),
        activeOfferId: null,
        assignedAt: now,
        ...(offer.batchId ? { batchId: offer.batchId } : {}),
      },
      $push: {
        statusHistory: {
          status: 'READY',
          at: now,
          actorId: riderId,
          actorRole: 'rider',
          note: offer.isBatched
            ? `Assigned to rider (batched route ${offer.batchId})`
            : 'Assigned to rider',
        },
      },
    },
    { new: true },
  );

  if (!order) {
    // Compensate Phase 2 AND Phase 1 — guarantees zero leaks & zero double assignment!
    await Rider.findOneAndUpdate(
      { _id: rider._id, activeOrderIds: offer.orderId },
      {
        $inc: { activeOrderCount: -1 },
        $pull: { activeOrderIds: offer.orderId },
      },
    );
    await DispatchOffer.updateOne({ _id: offer._id }, { $set: { status: 'CANCELLED' } });
    throw Errors.conflict(
      'ORDER_ALREADY_ASSIGNED',
      'Order is no longer available for assignment (already assigned or cancelled)',
    );
  }

  // If this was a batched assignment, tag sibling active order with same batchId
  if (offer.isBatched && offer.batchId) {
    await Order.updateMany(
      {
        _id: { $in: rider.activeOrderIds, $ne: order._id },
        status: { $in: ['READY', 'PICKED_UP'] },
        batchId: null,
      },
      { $set: { batchId: offer.batchId } },
    );
  }

  // Cancel any stray offers/timeout jobs for this order
  await DispatchOffer.updateMany(
    { orderId: order._id, _id: { $ne: offer._id }, status: 'PENDING' },
    { $set: { status: 'CANCELLED', respondedAt: now } },
  );

  // Recompute ETA using rider's live coordinates
  const riderPos = fromGeoPoint(rider.location);
  const pickup = fromGeoPoint(order.pickupLocation);
  const dropoff = fromGeoPoint(order.dropoffLocation);
  let etaMinutes = order.etaMinutes;

  if (riderPos && pickup && dropoff) {
    const totalKm = haversineDistanceKm(riderPos, pickup) + haversineDistanceKm(pickup, dropoff);
    etaMinutes = estimateEtaMinutes(totalKm, {
      speedKmh: rider.speedKmh ?? 24,
      surgeMultiplier: offer.surgeMultiplier,
    });
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          etaMinutes,
          estimatedDeliveryAt: new Date(now.getTime() + etaMinutes * 60_000),
        },
      },
    );
  }

  eventBus.emitOrderEvent(order._id.toString(), 'order.assigned', {
    orderId: order._id.toString(),
    riderId,
    riderName: rider.name,
    offerId: offer._id.toString(),
    isBatched: offer.isBatched,
    batchId: offer.batchId,
    etaMinutes,
    riderLocation: riderPos,
  });

  return {
    offerId: offer._id.toString(),
    orderId: order._id.toString(),
    riderId,
    status: 'ACCEPTED',
    isBatched: offer.isBatched,
    batchId: offer.batchId,
    etaMinutes,
  };
}

/**
 * Declines a pending offer and immediately advances dispatch to the next rider.
 */
export async function declineDispatchOffer(riderId: string, offerId: string): Promise<void> {
  const offer = await DispatchOffer.findOneAndUpdate(
    {
      _id: offerId,
      riderId: new mongoose.Types.ObjectId(riderId),
      status: 'PENDING',
    },
    { $set: { status: 'DECLINED', respondedAt: new Date() } },
    { new: true },
  );

  if (!offer) {
    throw Errors.notFound('Active pending offer not found for this rider');
  }

  await Order.updateOne(
    { _id: offer.orderId, activeOfferId: offer._id },
    { $set: { activeOfferId: null } },
  );

  await enqueueDispatchJob(offer.orderId.toString(), 50);
}

/**
 * Claims and executes one batch of due jobs from the persistent DispatchJob queue.
 * Also sweeps any expired PENDING offers as a safety net.
 */
export async function processDispatchQueueTick(batchSize = 20): Promise<number> {
  if (isTickRunning) return 0;
  isTickRunning = true;
  let processed = 0;

  try {
    const now = new Date();

    // Safety net: reclaim stuck PROCESSING jobs whose lease expired (crash recovery)
    await DispatchJob.updateMany(
      { status: 'PROCESSING', lockedUntil: { $lt: now } },
      { $set: { status: 'QUEUED', lockedUntil: null, lockedBy: null } },
    );

    // Safety net: expire any PENDING offer past expiresAt
    const expiredOffers = await DispatchOffer.find({
      status: 'PENDING',
      expiresAt: { $lte: now },
    }).limit(50);

    for (const stale of expiredOffers) {
      const updated = await DispatchOffer.findOneAndUpdate(
        { _id: stale._id, status: 'PENDING', expiresAt: { $lte: now } },
        { $set: { status: 'EXPIRED', respondedAt: now } },
        { new: true },
      );
      if (updated) {
        await Order.updateOne(
          { _id: stale.orderId, activeOfferId: stale._id },
          { $set: { activeOfferId: null } },
        );
        await enqueueDispatchJob(stale.orderId.toString(), 50);
      }
    }

    for (let i = 0; i < batchSize; i++) {
      const job = await DispatchJob.findOneAndUpdate(
        { status: 'QUEUED', runAt: { $lte: new Date() } },
        {
          $set: {
            status: 'PROCESSING',
            lockedBy: WORKER_ID,
            lockedUntil: new Date(Date.now() + LEASE_MS),
          },
          $inc: { attempts: 1 },
        },
        { sort: { runAt: 1, createdAt: 1 }, new: true },
      );

      if (!job) break;

      try {
        if (job.type === 'DISPATCH_ORDER') {
          await handleDispatchOrderJob(job);
        } else if (job.type === 'CHECK_OFFER_TIMEOUT') {
          await handleOfferTimeoutJob(job);
        }

        await DispatchJob.updateOne(
          { _id: job._id },
          { $set: { status: 'COMPLETED', lockedUntil: null } },
        );
        processed++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failed = job.attempts >= job.maxAttempts;
        await DispatchJob.updateOne(
          { _id: job._id },
          {
            $set: {
              status: failed ? 'FAILED' : 'QUEUED',
              lockedUntil: null,
              lastError: message,
              ...(failed ? {} : { runAt: new Date(Date.now() + 1000) }),
            },
          },
        );
        logger.error('Dispatch job failed', {
          jobId: job._id.toString(),
          type: job.type,
          orderId: job.orderId.toString(),
          error: message,
        });
      }
    }
  } finally {
    isTickRunning = false;
  }

  return processed;
}

export function startDispatchWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    void processDispatchQueueTick().catch((err) => {
      logger.error('Dispatch worker tick error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, env.DISPATCH_WORKER_POLL_MS);
  workerTimer.unref();
  logger.info('Async dispatch worker started', {
    workerId: WORKER_ID,
    pollMs: env.DISPATCH_WORKER_POLL_MS,
  });
}

export function stopDispatchWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

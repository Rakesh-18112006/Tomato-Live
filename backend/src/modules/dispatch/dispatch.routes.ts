import { Router } from 'express';
import { Errors } from '../../utils/errors.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { Order } from '../orders/order.model.js';
import { Rider } from '../riders/rider.model.js';
import { DispatchJob } from './dispatchJob.model.js';
import { DispatchOffer } from './dispatchOffer.model.js';
import {
  acceptDispatchOffer,
  declineDispatchOffer,
} from './dispatch.worker.js';
import { computeSurgeSnapshot } from './surge.service.js';

export const dispatchRiderRouter = Router();
export const dispatchOpsRouter = Router();

/**
 * GET /api/riders/:id/offers
 * Exact automated test hook contract:
 *   Returns { offers: [{ offer_id, order_id, ... }] }
 */
dispatchRiderRouter.get(
  '/:id/offers',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      const riderId = req.params.id;
      if (req.user!.role === 'rider' && req.user!.userId !== riderId) {
        throw Errors.forbidden('Riders can only view their own offers');
      }

      const now = new Date();
      const pendingOffers = await DispatchOffer.find({
        riderId,
        status: 'PENDING',
        expiresAt: { $gt: now },
      })
        .sort({ createdAt: 1 })
        .lean();

      res.json({
        offers: pendingOffers.map((o) => ({
          offer_id: o._id.toString(),
          order_id: o.orderId.toString(),
          distance_km: o.distanceKm,
          is_batched: o.isBatched,
          batch_id: o.batchId,
          surge_multiplier: o.surgeMultiplier,
          expires_at: o.expiresAt.toISOString(),
        })),
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/riders/:id/offers/:offerId/accept
 * Atomically accepts a dispatch offer using 3-phase CAS + compensation.
 */
dispatchRiderRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role === 'rider' && req.user!.userId !== riderId) {
        throw Errors.forbidden('Riders can only accept their own offers');
      }

      const result = await acceptDispatchOffer(riderId, String(req.params.offerId));
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/riders/:id/offers/:offerId/decline
 * Declines a pending offer and triggers immediate re-dispatch.
 */
dispatchRiderRouter.post(
  '/:id/offers/:offerId/decline',
  authenticate,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role === 'rider' && req.user!.userId !== riderId) {
        throw Errors.forbidden('Riders can only decline their own offers');
      }

      await declineDispatchOffer(riderId, String(req.params.offerId));
      res.status(200).json({ declined: true, offerId: req.params.offerId });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/dispatch/metrics
 * Real-time dispatch queue, surge multiplier, batching and fleet summary.
 */
dispatchOpsRouter.get('/metrics', authenticate, async (_req, res, next) => {
  try {
    const [
      surge,
      queuedJobs,
      processingJobs,
      failedJobs,
      pendingOffers,
      batchedOrders,
      activeRiders,
      ordersByStatus,
    ] = await Promise.all([
      computeSurgeSnapshot(true),
      DispatchJob.countDocuments({ status: 'QUEUED' }),
      DispatchJob.countDocuments({ status: 'PROCESSING' }),
      DispatchJob.countDocuments({ status: 'FAILED' }),
      DispatchOffer.countDocuments({ status: 'PENDING', expiresAt: { $gt: new Date() } }),
      Order.countDocuments({ batchId: { $ne: null } }),
      Rider.countDocuments({ isOnline: true }),
      Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);

    const statusCounts: Record<string, number> = {};
    for (const row of ordersByStatus) {
      statusCounts[row._id] = row.count;
    }

    res.json({
      surge,
      queue: {
        queued: queuedJobs,
        processing: processingJobs,
        failed: failedJobs,
      },
      offers: {
        pending: pendingOffers,
      },
      batching: {
        batchedOrders,
      },
      fleet: {
        onlineRiders: activeRiders,
      },
      orders: statusCounts,
    });
  } catch (err) {
    next(err);
  }
});

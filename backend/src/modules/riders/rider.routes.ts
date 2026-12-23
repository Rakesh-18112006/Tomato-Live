import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { Errors } from '../../utils/errors.js';
import { fromGeoPoint } from '../../utils/geo.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { Rider } from './rider.model.js';
import {
  getLatestRiderLocation,
  getRiderTrail,
  recordRiderLocationPing,
} from './location.store.js';

export const riderRouter = Router();

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speedKmh: z.number().min(0).max(150).optional(),
  speed_kmh: z.number().min(0).max(150).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
});

/**
 * POST /api/riders/:id/location
 * High-frequency rider GPS ingestion (every ~5s).
 * Writes are coalesced in memory and flushed via batched bulkWrite.
 */
riderRouter.post(
  '/:id/location',
  authenticate,
  requireRole('rider', 'admin'),
  validate(locationPingSchema),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);

      // Riders may only update their own location
      if (req.user!.role === 'rider' && req.user!.userId !== riderId) {
        throw Errors.forbidden('Riders can only update their own location');
      }

      const riderExists = await Rider.exists({ _id: riderId });
      if (!riderExists) {
        throw Errors.notFound(`Rider ${riderId} not found`);
      }

      let recordedAt = new Date();
      if (req.body.timestamp !== undefined) {
        const parsedTs = new Date(req.body.timestamp);
        if (!Number.isNaN(parsedTs.getTime())) {
          recordedAt = parsedTs;
        }
      }

      const { snapshot, activeOrdersUpdated } = await recordRiderLocationPing({
        riderId,
        lat: req.body.lat,
        lng: req.body.lng,
        heading: req.body.heading,
        speedKmh: req.body.speedKmh ?? req.body.speed_kmh,
        recordedAt,
      });

      res.status(200).json({
        riderId: snapshot.riderId,
        location: { lat: snapshot.lat, lng: snapshot.lng },
        isOnline: true,
        lastPingAt: snapshot.recordedAt.toISOString(),
        activeOrdersUpdated,
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/riders
 * Returns rider fleet status (used by ops dashboard & monitoring).
 */
riderRouter.get('/', authenticate, requireRole('admin', 'restaurant'), async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = {};
    if (req.query.online === 'true') filter.isOnline = true;
    if (req.query.online === 'false') filter.isOnline = false;

    const riders = await Rider.find(filter).sort({ updatedAt: -1 }).limit(500).lean();
    res.json({
      riders: riders.map((r) => {
        const cached = getLatestRiderLocation(r._id.toString());
        return {
          id: r._id.toString(),
          name: r.name,
          capacity: r.capacity,
          activeOrderCount: r.activeOrderCount,
          activeOrderIds: (r.activeOrderIds ?? []).map((id) => id.toString()),
          isOnline: cached ? cached.isOnline : r.isOnline,
          location: cached ? { lat: cached.lat, lng: cached.lng } : fromGeoPoint(r.location),
          heading: cached?.heading ?? r.heading,
          speedKmh: cached?.speedKmh ?? r.speedKmh,
          lastPingAt: cached?.recordedAt ?? r.lastPingAt,
          totalCompletedDeliveries: r.totalCompletedDeliveries,
        };
      }),
      count: riders.length,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/riders/:id
 * Returns rider details, latest live location, and short breadcrumb trail.
 */
riderRouter.get('/:id', authenticate, async (req, res, next) => {
  try {
    const riderId = String(req.params.id);
    if (req.user!.role === 'rider' && req.user!.userId !== riderId) {
      throw Errors.forbidden('Riders can only view their own profile');
    }

    const rider = await Rider.findById(riderId).lean();
    if (!rider) {
      throw Errors.notFound(`Rider ${riderId} not found`);
    }

    const cached = getLatestRiderLocation(riderId);
    res.json({
      id: rider._id.toString(),
      name: rider.name,
      capacity: rider.capacity,
      activeOrderCount: rider.activeOrderCount,
      activeOrderIds: (rider.activeOrderIds ?? []).map((id) => id.toString()),
      isOnline: cached ? cached.isOnline : rider.isOnline,
      location: cached ? { lat: cached.lat, lng: cached.lng } : fromGeoPoint(rider.location),
      heading: cached?.heading ?? rider.heading,
      speedKmh: cached?.speedKmh ?? rider.speedKmh,
      lastPingAt: cached?.recordedAt ?? rider.lastPingAt,
      totalCompletedDeliveries: rider.totalCompletedDeliveries,
      trail: getRiderTrail(riderId),
    });
  } catch (err) {
    next(err);
  }
});

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { Errors } from '../../utils/errors.js';
import { toGeoPoint } from '../../utils/geo.js';
import { signToken } from '../auth/auth.service.js';
import { User } from '../auth/user.model.js';
import { Rider } from '../riders/rider.model.js';
import { Restaurant } from './restaurant.model.js';

export const evalRouter = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitterCoord(base: { lat: number; lng: number }, spreadDeg = 0.015) {
  return {
    lat: Number((base.lat + (Math.random() - 0.5) * spreadDeg).toFixed(6)),
    lng: Number((base.lng + (Math.random() - 0.5) * spreadDeg).toFixed(6)),
  };
}

/**
 * Automated evaluation actor provisioning hook.
 * Gated strictly by ENABLE_EVAL_HOOKS environment variable.
 *
 * Exact contract:
 *   POST /api/eval/actors
 *   Body: { riders, restaurants, customers, near: { lat, lng }, rider_capacity }
 *   Response: {
 *     riders: [{ id, token, capacity }],
 *     restaurants: [{ id, token }],
 *     customers: [{ id, token }]
 *   }
 */
evalRouter.post('/actors', validate(evalActorsSchema), async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_HOOKS) {
      throw Errors.forbidden('Eval hooks are disabled on this deployment');
    }

    const { riders, restaurants, customers, near, rider_capacity } = req.body;
    const batchId = crypto.randomBytes(6).toString('hex');
    const sharedHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 4);
    const now = new Date();

    const riderResults: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurantResults: Array<{ id: string; token: string }> = [];
    const customerResults: Array<{ id: string; token: string }> = [];

    if (riders > 0) {
      const riderUsers = Array.from({ length: riders }, (_, idx) => ({
        name: `Eval Rider ${batchId}-${idx + 1}`,
        email: `rider-${batchId}-${idx + 1}@eval.tomato.local`,
        passwordHash: sharedHash,
        role: 'rider' as const,
        isEvalActor: true,
      }));
      const createdUsers = await User.insertMany(riderUsers);

      const riderDocs = createdUsers.map((u) => {
        const coords = jitterCoord(near, 0.01);
        return {
          _id: u._id,
          name: u.name,
          capacity: rider_capacity,
          activeOrderCount: 0,
          activeOrderIds: [],
          isOnline: true,
          location: toGeoPoint(coords),
          lastPingAt: now,
          speedKmh: 24,
        };
      });
      await Rider.insertMany(riderDocs);

      for (const u of createdUsers) {
        const token = signToken({
          userId: u._id.toString(),
          role: 'rider',
          email: u.email,
          name: u.name,
        });
        riderResults.push({
          id: u._id.toString(),
          token,
          capacity: rider_capacity,
        });
      }
    }

    if (restaurants > 0) {
      const restaurantUsers = Array.from({ length: restaurants }, (_, idx) => ({
        name: `Eval Kitchen ${batchId}-${idx + 1}`,
        email: `restaurant-${batchId}-${idx + 1}@eval.tomato.local`,
        passwordHash: sharedHash,
        role: 'restaurant' as const,
        isEvalActor: true,
      }));
      const createdUsers = await User.insertMany(restaurantUsers);

      const restaurantDocs = createdUsers.map((u) => ({
        _id: u._id,
        name: u.name,
        location: toGeoPoint(jitterCoord(near, 0.01)),
        isOpen: true,
      }));
      await Restaurant.insertMany(restaurantDocs);

      for (const u of createdUsers) {
        const token = signToken({
          userId: u._id.toString(),
          role: 'restaurant',
          email: u.email,
          name: u.name,
        });
        restaurantResults.push({
          id: u._id.toString(),
          token,
        });
      }
    }

    if (customers > 0) {
      const customerUsers = Array.from({ length: customers }, (_, idx) => ({
        name: `Eval Customer ${batchId}-${idx + 1}`,
        email: `customer-${batchId}-${idx + 1}@eval.tomato.local`,
        passwordHash: sharedHash,
        role: 'customer' as const,
        isEvalActor: true,
      }));
      const createdUsers = await User.insertMany(customerUsers);

      for (const u of createdUsers) {
        const token = signToken({
          userId: u._id.toString(),
          role: 'customer',
          email: u.email,
          name: u.name,
        });
        customerResults.push({
          id: u._id.toString(),
          token,
        });
      }
    }

    res.status(201).json({
      riders: riderResults,
      restaurants: restaurantResults,
      customers: customerResults,
    });
  } catch (err) {
    next(err);
  }
});

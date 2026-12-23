import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { authenticate } from './auth.middleware.js';
import { loginUser, registerUser } from './auth.service.js';
import { Rider } from '../riders/rider.model.js';
import { Restaurant } from '../eval/restaurant.model.js';
import { toGeoPoint } from '../../utils/geo.js';

export const authRouter = Router();

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  capacity: z.number().int().min(1).max(5).optional(),
  location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

authRouter.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    const result = await registerUser(req.body);
    const point = req.body.location ? toGeoPoint(req.body.location) : undefined;

    if (result.user.role === 'rider') {
      await Rider.findOneAndUpdate(
        { _id: result.user.id },
        {
          $setOnInsert: {
            _id: result.user.id,
            name: result.user.name,
            capacity: req.body.capacity ?? 2,
            activeOrderCount: 0,
            activeOrderIds: [],
            isOnline: Boolean(point),
            lastPingAt: point ? new Date() : null,
            ...(point ? { location: point } : {}),
          },
        },
        { upsert: true },
      );
    } else if (result.user.role === 'restaurant') {
      await Restaurant.findOneAndUpdate(
        { _id: result.user.id },
        {
          $setOnInsert: {
            _id: result.user.id,
            name: result.user.name,
            location: point ?? toGeoPoint({ lat: 12.9716, lng: 77.5946 }),
          },
        },
        { upsert: true },
      );
    }

    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', validate(loginSchema), async (req, res, next) => {
  try {
    const result = await loginUser(req.body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', authenticate, (req, res) => {
  res.json({ user: req.user });
});

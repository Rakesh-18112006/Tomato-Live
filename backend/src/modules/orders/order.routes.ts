import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { Errors } from '../../utils/errors.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { Order, type OrderStatus } from './order.model.js';
import {
  assertCanViewOrder,
  createOrder,
  serializeOrder,
  transitionOrderStatus,
} from './order.service.js';

export const orderRouter = Router();

// Optional surge calculator injected by dispatch module
let surgeProvider: () => Promise<number> = async () => 1;
export function registerSurgeProvider(fn: () => Promise<number>) {
  surgeProvider = fn;
}

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const itemSchema = z.object({
  name: z.string().min(1).max(120).default('Menu Item'),
  quantity: z.number().int().min(1).max(100).optional(),
  qty: z.number().int().min(1).max(100).optional(),
  price: z.number().min(0).max(100000).optional(),
  unit_price: z.number().min(0).max(100000).optional(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).optional(),
  restaurantId: z.string().min(1).optional(),
  items: z.array(itemSchema).min(1).optional(),
  dropoff: latLngSchema.optional(),
  dropoffLocation: latLngSchema.optional(),
  delivery_location: latLngSchema.optional(),
  pickup: latLngSchema.optional(),
  pickupLocation: latLngSchema.optional(),
  delivery_address: z.string().max(300).optional(),
  promisedPrepMinutes: z.number().int().min(1).max(120).optional(),
  total: z.number().min(0).max(1000000).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  note: z.string().max(300).optional(),
  reason: z.string().max(300).optional(),
});

/**
 * POST /api/orders
 * Requires Idempotency-Key header. Returns order JSON including { id, status, total }.
 */
orderRouter.post(
  '/',
  authenticate,
  requireRole('customer', 'admin'),
  validate(createOrderSchema),
  async (req, res, next) => {
    try {
      const idempotencyKey =
        (req.headers['idempotency-key'] as string | undefined)?.trim() ||
        (req.headers['x-idempotency-key'] as string | undefined)?.trim();

      if (!idempotencyKey) {
        throw Errors.badRequest('Missing required Idempotency-Key header');
      }

      const body = req.body;
      const restaurantId = body.restaurant_id ?? body.restaurantId;
      if (!restaurantId) {
        throw Errors.validation('restaurant_id is required');
      }

      const dropoffLocation = body.dropoff ?? body.dropoffLocation ?? body.delivery_location;
      if (!dropoffLocation) {
        throw Errors.validation('dropoff coordinates ({ lat, lng }) are required');
      }

      const normalizedItems =
        body.items && body.items.length > 0
          ? body.items.map((item: z.infer<typeof itemSchema>) => ({
              name: item.name,
              quantity: item.quantity ?? item.qty ?? 1,
              price: item.price ?? item.unit_price ?? 0,
            }))
          : null;

      if (!normalizedItems && body.total === undefined) {
        throw Errors.validation('Provide non-empty items array or explicit total');
      }

      const orderItems = normalizedItems ?? [];

      const surgeMultiplier = await surgeProvider();

      const { order, replayed } = await createOrder(req.user!, idempotencyKey, {
        restaurantId,
        items: orderItems,
        dropoffLocation,
        pickupLocation: body.pickup ?? body.pickupLocation,
        promisedPrepMinutes: body.promisedPrepMinutes,
        surgeMultiplier,
        totalOverride: body.total,
      });

      if (replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
        res.status(200).json(serializeOrder(order));
        return;
      }

      res.status(201).json(serializeOrder(order));
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/orders
 * Lists orders visible to the authenticated user (great for ops dashboard & debugging).
 */
orderRouter.get('/', authenticate, async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = {};
    if (req.user!.role === 'customer') filter.customerId = req.user!.userId;
    if (req.user!.role === 'restaurant') filter.restaurantId = req.user!.userId;
    if (req.user!.role === 'rider') filter.assignedRiderId = req.user!.userId;

    if (typeof req.query.status === 'string') {
      filter.status = req.query.status;
    }

    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(limit);
    res.json({ orders: orders.map(serializeOrder), count: orders.length });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/orders/:id
 * Returns order JSON including { id, status, total }.
 */
orderRouter.get('/:id', authenticate, async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      throw Errors.notFound(`Order ${req.params.id} not found`);
    }
    assertCanViewOrder(order, req.user!);
    res.json(serializeOrder(order));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/orders/:id/status
 * Transitions an order through the strict state machine.
 */
orderRouter.post(
  '/:id/status',
  authenticate,
  validate(statusUpdateSchema),
  async (req, res, next) => {
    try {
      const updated = await transitionOrderStatus(
        String(req.params.id),
        req.body.status as OrderStatus,
        req.user!,
        { note: req.body.note, reason: req.body.reason },
      );
      res.json(serializeOrder(updated));
    } catch (err) {
      next(err);
    }
  },
);

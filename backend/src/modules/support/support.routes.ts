import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { Errors } from '../../utils/errors.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { Order } from '../orders/order.model.js';
import { askSupport } from './support.service.js';
import { toolClassifyDelay } from './support.tools.js';

export const supportRouter = Router();

const askSchema = z.object({
  question: z.string().min(1).max(1000).optional(),
  message: z.string().min(1).max(1000).optional(),
  order_id: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
});

/**
 * POST /api/support/ask
 * Answers "where is my order?" and "why is it late?" grounded strictly
 * in real order data retrieved via tool calls — never inventing a status.
 */
supportRouter.post('/ask', authenticate, validate(askSchema), async (req, res, next) => {
  try {
    const question = req.body.question ?? req.body.message;
    const orderId = req.body.order_id ?? req.body.orderId;

    if (!question) {
      throw Errors.validation('question is required');
    }
    if (!orderId) {
      throw Errors.validation('order_id is required');
    }

    const result = await askSupport({
      question,
      orderId,
      user: req.user!,
    });

    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/support/delays
 * Ops endpoint: classifies delay reasons across active delayed/unassigned orders.
 */
supportRouter.get('/delays', authenticate, requireRole('admin', 'restaurant'), async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = {
      status: { $in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] },
    };
    if (req.user!.role === 'restaurant') {
      filter.restaurantId = req.user!.userId;
    }

    const orders = await Order.find(filter).sort({ placedAt: 1 }).limit(100).select('_id status').lean();
    const classifications = await Promise.all(
      orders.map(async (o) => ({
        orderId: o._id.toString(),
        status: o.status,
        ...(await toolClassifyDelay(o._id.toString())),
      })),
    );

    const summary: Record<string, number> = {};
    for (const c of classifications) {
      summary[c.reason] = (summary[c.reason] ?? 0) + 1;
    }

    res.json({
      totalActive: classifications.length,
      summary,
      orders: classifications,
    });
  } catch (err) {
    next(err);
  }
});

import { Router } from 'express';
import { z } from 'zod';
import { Errors } from '../../utils/errors.js';
import {
  processPaymentWebhook,
  verifyWebhookSignature,
  type WebhookEventPayload,
} from './payment.service.js';

export const paymentRouter = Router();

const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().min(0),
  }),
});

/**
 * POST /api/payments/webhook
 * Exact contract:
 *   Body: { id, type: "payment.succeeded", data: { order_id, amount } }
 *   Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
paymentRouter.post('/webhook', async (req, res, next) => {
  try {
    const rawBody = req.rawBody;
    const sigHeader = req.headers['x-signature'] as string | undefined;

    if (!rawBody) {
      throw Errors.badRequest('Raw request body unavailable for signature verification');
    }

    // Verify HMAC-SHA256 signature & replay window BEFORE trusting or validating payload
    const parsedSig = verifyWebhookSignature(sigHeader, rawBody);

    const parsed = webhookSchema.safeParse(req.body);
    if (!parsed.success) {
      next(parsed.error);
      return;
    }

    const result = await processPaymentWebhook(
      parsed.data as WebhookEventPayload,
      rawBody,
      parsedSig.timestamp,
    );

    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

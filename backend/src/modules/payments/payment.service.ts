import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError, Errors } from '../../utils/errors.js';
import { eventBus } from '../../utils/eventBus.js';
import { Order } from '../orders/order.model.js';
import { PaymentEvent } from './paymentEvent.model.js';

export interface ParsedSignature {
  timestamp: number;
  signatureHex: string;
}

/**
 * Parses `X-Signature: t=<unix seconds>,v1=<hex hmac-sha256>`.
 */
export function parseSignatureHeader(header: string | undefined): ParsedSignature {
  if (!header) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = header.split(',').map((p) => p.trim());
  let tValue: string | undefined;
  let v1Value: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') tValue = val;
    if (key === 'v1') v1Value = val;
  }

  if (!tValue || !v1Value || !/^\d+$/.test(tValue) || !/^[0-9a-fA-F]{64}$/.test(v1Value)) {
    throw new AppError(
      401,
      'MALFORMED_SIGNATURE',
      'X-Signature must follow format: t=<unix_seconds>,v1=<64-char hex HMAC-SHA256>',
    );
  }

  return {
    timestamp: Number(tValue),
    signatureHex: v1Value.toLowerCase(),
  };
}

/**
 * Computes expected HMAC-SHA256 signature for `<t>.<rawBody>`.
 */
export function computeWebhookSignature(
  timestamp: number,
  rawBody: string,
  secret = env.PAYMENT_WEBHOOK_SECRET,
): string {
  const signedPayload = `${timestamp}.${rawBody}`;
  return crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
}

/**
 * Verifies timestamp freshness (anti-replay) and constant-time HMAC equality (anti-forgery).
 */
export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: string,
  secret = env.PAYMENT_WEBHOOK_SECRET,
  toleranceSeconds = env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
): ParsedSignature {
  const parsed = parseSignatureHeader(header);

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      `Webhook timestamp outside allowed ${toleranceSeconds}s replay window`,
    );
  }

  const expectedHex = computeWebhookSignature(parsed.timestamp, rawBody, secret);
  const actualBuf = Buffer.from(parsed.signatureHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed');
  }

  return parsed;
}

export interface WebhookEventPayload {
  id: string;
  type: 'payment.succeeded' | 'payment.failed';
  data: {
    order_id: string;
    amount: number;
  };
}

export async function processPaymentWebhook(
  payload: WebhookEventPayload,
  rawBody: string,
  signatureTimestamp: number,
): Promise<{
  received: true;
  duplicate: boolean;
  orderId: string;
  orderStatus: string;
  paymentStatus: string;
}> {
  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');

  // Step 1: Claim event ID idempotently using unique DB index
  try {
    await PaymentEvent.create({
      eventId: payload.id,
      type: payload.type,
      orderId: payload.data.order_id,
      amount: payload.data.amount,
      signatureTimestamp,
      payloadHash,
      outcome: 'processed',
      processedAt: new Date(),
    });
  } catch (err: unknown) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: number }).code === 11000
    ) {
      const existingOrder = await Order.findById(payload.data.order_id).lean();
      return {
        received: true,
        duplicate: true,
        orderId: payload.data.order_id,
        orderStatus: existingOrder?.status ?? 'UNKNOWN',
        paymentStatus: existingOrder?.paymentStatus ?? 'UNKNOWN',
      };
    }
    throw err;
  }

  // Step 2: Load the target order
  if (!/^[a-fA-F0-9]{24}$/.test(payload.data.order_id)) {
    await PaymentEvent.updateOne({ eventId: payload.id }, { $set: { outcome: 'rejected' } });
    throw Errors.badRequest(`Invalid order_id format: ${payload.data.order_id}`);
  }
  const order = await Order.findById(payload.data.order_id);
  if (!order) {
    await PaymentEvent.updateOne({ eventId: payload.id }, { $set: { outcome: 'rejected' } });
    throw Errors.notFound(`Order ${payload.data.order_id} not found`);
  }

  // Step 3: Verify payment amount matches order total (within 1 cent rounding tolerance)
  if (Math.abs(payload.data.amount - order.total) > 0.01) {
    await PaymentEvent.updateOne({ eventId: payload.id }, { $set: { outcome: 'rejected' } });
    throw Errors.badRequest(
      `Payment amount (${payload.data.amount}) does not match order total (${order.total})`,
      { expected: order.total, received: payload.data.amount },
    );
  }

  const now = new Date();

  if (payload.type === 'payment.succeeded') {
    // Atomically mark payment succeeded and auto-accept if still PLACED
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, paymentStatus: { $ne: 'SUCCEEDED' } },
      {
        $set: {
          paymentStatus: 'SUCCEEDED',
          paymentId: payload.id,
          paidAt: now,
          ...(order.status === 'PLACED' ? { status: 'ACCEPTED', acceptedAt: now } : {}),
        },
        ...(order.status === 'PLACED'
          ? {
              $push: {
                statusHistory: {
                  status: 'ACCEPTED',
                  at: now,
                  actorRole: 'system',
                  note: `Auto-accepted after verified payment ${payload.id}`,
                },
              },
            }
          : {}),
      },
      { new: true },
    );

    const finalOrder = updated ?? order;

    eventBus.emitOrderEvent(finalOrder._id.toString(), 'order.payment', {
      paymentId: payload.id,
      paymentStatus: finalOrder.paymentStatus,
      amount: payload.data.amount,
      status: finalOrder.status,
    });

    if (order.status === 'PLACED' && finalOrder.status === 'ACCEPTED') {
      eventBus.emitOrderEvent(finalOrder._id.toString(), 'order.status', {
        status: 'ACCEPTED',
        previousStatus: 'PLACED',
        etaMinutes: finalOrder.etaMinutes,
        estimatedDeliveryAt: finalOrder.estimatedDeliveryAt,
        note: 'Auto-accepted after payment succeeded',
      });
    }

    return {
      received: true,
      duplicate: false,
      orderId: finalOrder._id.toString(),
      orderStatus: finalOrder.status,
      paymentStatus: finalOrder.paymentStatus,
    };
  }

  // payment.failed
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, paymentStatus: 'PENDING' },
    {
      $set: {
        paymentStatus: 'FAILED',
        paymentId: payload.id,
      },
    },
    { new: true },
  );

  const finalOrder = updated ?? order;

  eventBus.emitOrderEvent(finalOrder._id.toString(), 'order.payment', {
    paymentId: payload.id,
    paymentStatus: finalOrder.paymentStatus,
    amount: payload.data.amount,
    status: finalOrder.status,
  });

  return {
    received: true,
    duplicate: false,
    orderId: finalOrder._id.toString(),
    orderStatus: finalOrder.status,
    paymentStatus: finalOrder.paymentStatus,
  };
}

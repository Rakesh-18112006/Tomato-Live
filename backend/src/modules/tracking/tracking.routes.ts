import { Router, type Response } from 'express';
import { Errors } from '../../utils/errors.js';
import { eventBus, type RealtimeEvent } from '../../utils/eventBus.js';
import { fromGeoPoint } from '../../utils/geo.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { Order } from '../orders/order.model.js';
import { assertCanViewOrder } from '../orders/order.service.js';
import { getLatestRiderLocation } from '../riders/location.store.js';
import { Rider } from '../riders/rider.model.js';

export const orderTrackingRouter = Router();
export const globalTrackingRouter = Router();

function initSse(res: Response) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

function sendSseEvent(res: Response, eventName: string, data: unknown) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/**
 * GET /api/orders/:id/track
 * Server-Sent Events (SSE) stream for live order status, rider GPS location, and ETA updates.
 * Accepts JWT via Authorization Bearer header OR `?token=<jwt>` query param for EventSource.
 */
orderTrackingRouter.get('/:id/track', authenticate, async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const order = await Order.findById(orderId);
    if (!order) {
      throw Errors.notFound(`Order ${orderId} not found`);
    }
    assertCanViewOrder(order, req.user!);

    initSse(res);

    // Fetch current rider location snapshot if assigned
    let riderInfo: Record<string, unknown> | null = null;
    if (order.assignedRiderId) {
      const rId = order.assignedRiderId.toString();
      const cached = getLatestRiderLocation(rId);
      const riderDoc = await Rider.findById(rId).select('name isOnline location heading speedKmh lastPingAt').lean();
      if (cached || riderDoc) {
        riderInfo = {
          id: rId,
          name: riderDoc?.name ?? 'Rider',
          isOnline: cached ? cached.isOnline : riderDoc?.isOnline ?? false,
          location: cached ? { lat: cached.lat, lng: cached.lng } : fromGeoPoint(riderDoc?.location),
          heading: cached?.heading ?? riderDoc?.heading,
          speedKmh: cached?.speedKmh ?? riderDoc?.speedKmh,
          lastPingAt: cached?.recordedAt ?? riderDoc?.lastPingAt,
        };
      }
    }

    // Push immediate current snapshot so clients render instantly on connect
    sendSseEvent(res, 'snapshot', {
      orderId: order._id.toString(),
      status: order.status,
      paymentStatus: order.paymentStatus,
      total: Number(order.total.toFixed(2)),
      pickupLocation: fromGeoPoint(order.pickupLocation),
      dropoffLocation: fromGeoPoint(order.dropoffLocation),
      etaMinutes: order.etaMinutes,
      estimatedDeliveryAt: order.estimatedDeliveryAt,
      batchId: order.batchId,
      surgeMultiplier: order.surgeMultiplier,
      rider: riderInfo,
      timestamp: new Date().toISOString(),
    });

    const listener = (evt: RealtimeEvent) => {
      sendSseEvent(res, evt.type, evt);
    };

    const channel = `order:${order._id.toString()}`;
    eventBus.on(channel, listener);

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15_000);
    heartbeat.unref();

    req.on('close', () => {
      clearInterval(heartbeat);
      eventBus.off(channel, listener);
      res.end();
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/tracking/live
 * Global ops SSE stream for the live control tower dashboard.
 */
globalTrackingRouter.get('/live', authenticate, requireRole('admin', 'restaurant'), (req, res) => {
  initSse(res);
  sendSseEvent(res, 'connected', { timestamp: new Date().toISOString() });

  const listener = (evt: RealtimeEvent) => {
    sendSseEvent(res, evt.type, evt);
  };

  eventBus.on('global', listener);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15_000);
  heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    eventBus.off('global', listener);
    res.end();
  });
});

import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createRateLimiter } from './middleware/rateLimiter.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { orderRouter, registerSurgeProvider } from './modules/orders/order.routes.js';
import { registerOrderLifecycleHooks } from './modules/orders/order.service.js';
import { paymentRouter } from './modules/payments/payment.routes.js';
import {
  registerLocationSurgeGetter,
  registerRiderOfflineHook,
} from './modules/riders/location.store.js';
import { riderRouter } from './modules/riders/rider.routes.js';
import {
  cancelPendingOffersForOrder,
  enqueueDispatchJob,
  expireOffersForOfflineRiders,
} from './modules/dispatch/dispatch.worker.js';
import {
  dispatchOpsRouter,
  dispatchRiderRouter,
} from './modules/dispatch/dispatch.routes.js';
import {
  computeSurgeSnapshot,
  getCachedSurgeMultiplier,
} from './modules/dispatch/surge.service.js';
import {
  globalTrackingRouter,
  orderTrackingRouter,
} from './modules/tracking/tracking.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { openApiSpec } from './modules/docs/openapi.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(
    cors({
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(','),
      credentials: true,
    }),
  );

  // Capture raw UTF-8 body so HMAC-SHA256 payment webhook verification signs exact bytes
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf.toString('utf8');
      },
    }),
  );

  // Wire decoupled lifecycle hooks across modules (prevents circular imports)
  registerOrderLifecycleHooks({
    onReady: async (orderId) => {
      await enqueueDispatchJob(orderId, 0);
    },
    onCancelled: async (orderId) => {
      await cancelPendingOffersForOrder(orderId);
    },
  });
  registerRiderOfflineHook(expireOffersForOfflineRiders);
  registerSurgeProvider(async () => (await computeSurgeSnapshot()).multiplier);
  registerLocationSurgeGetter(getCachedSurgeMultiplier);

  // Health endpoints
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'tomato-live-backend',
      timestamp: new Date().toISOString(),
      surgeMultiplier: getCachedSurgeMultiplier(),
      evalHooksEnabled: env.ENABLE_EVAL_HOOKS,
    });
  });

  // OpenAPI 3.1 docs at /docs (required contract)
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Rate limiting (BONUS feature) — higher allowance for high-frequency location pings
  const apiLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
    keyPrefix: 'api',
    skip: (req) =>
      req.path.endsWith('/location') ||
      req.path === '/payments/webhook' ||
      req.path.startsWith('/eval/'),
  });
  const locationLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    maxRequests: env.RATE_LIMIT_LOCATION_MAX_REQUESTS,
    keyPrefix: 'location',
  });

  app.use('/api', apiLimiter);
  app.use('/api/riders/:id/location', locationLimiter);

  // Mount feature routers
  app.use('/api/auth', authRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/orders', orderTrackingRouter); // GET /api/orders/:id/track (SSE)
  app.use('/api/payments', paymentRouter);
  app.use('/api/riders', dispatchRiderRouter); // GET /offers, POST /offers/:offerId/accept|decline
  app.use('/api/riders', riderRouter);         // POST /:id/location, GET /, GET /:id
  app.use('/api/dispatch', dispatchOpsRouter);
  app.use('/api/tracking', globalTrackingRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

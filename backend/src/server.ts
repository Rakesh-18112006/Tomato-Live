import http from 'node:http';
import { createApp } from './app.js';
import { connectDB, disconnectDB } from './config/db.js';
import { env } from './config/env.js';
import {
  startDispatchWorker,
  stopDispatchWorker,
} from './modules/dispatch/dispatch.worker.js';
import {
  startLocationWorkers,
  stopLocationWorkers,
} from './modules/riders/location.store.js';
import { logger } from './utils/logger.js';

async function bootstrap() {
  if (env.NODE_ENV === 'production' && env.JWT_SECRET.includes('dev_secret')) {
    logger.warn('JWT_SECRET appears to be a default development value; set a strong secret in production.');
  }
  await connectDB(env.MONGODB_URI);

  const app = createApp();
  const server = http.createServer(app);

  // Start background async workers (never run dispatch inside HTTP handlers)
  startLocationWorkers();
  startDispatchWorker();

  server.listen(env.PORT, () => {
    logger.info('Tomato Live backend listening', {
      port: env.PORT,
      docs: `http://localhost:${env.PORT}/docs`,
      evalHooks: env.ENABLE_EVAL_HOOKS,
    });
  });

  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    stopDispatchWorker();
    await stopLocationWorkers();
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error('Failed to bootstrap server', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});

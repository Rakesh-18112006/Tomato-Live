import dotenv from 'dotenv';

dotenv.config();

const parseNumber = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const parseBool = (value: string | undefined, fallback: boolean): boolean => {
  if (!value) return fallback;
  return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
};

export const env = {
  PORT: parseNumber(process.env.PORT, 4000),
  NODE_ENV: process.env.NODE_ENV ?? 'development',
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? '*',

  MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/tomato_live',

  JWT_SECRET: process.env.JWT_SECRET ?? 'tomato_live_dev_secret_change_in_prod',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN ?? '24h',

  PAYMENT_WEBHOOK_SECRET: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: parseNumber(process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS, 300),

  ENABLE_EVAL_HOOKS: parseBool(process.env.ENABLE_EVAL_HOOKS, true),

  RIDER_OFFLINE_THRESHOLD_SECONDS: parseNumber(process.env.RIDER_OFFLINE_THRESHOLD_SECONDS, 60),
  RIDER_LOCATION_FLUSH_MS: parseNumber(process.env.RIDER_LOCATION_FLUSH_MS, 200),
  OFFLINE_SWEEP_INTERVAL_MS: parseNumber(process.env.OFFLINE_SWEEP_INTERVAL_MS, 5000),

  DISPATCH_RADIUS_KM: parseNumber(process.env.DISPATCH_RADIUS_KM, 8),
  DISPATCH_MAX_RADIUS_KM: parseNumber(process.env.DISPATCH_MAX_RADIUS_KM, 20),
  DISPATCH_OFFER_TIMEOUT_SECONDS: parseNumber(process.env.DISPATCH_OFFER_TIMEOUT_SECONDS, 30),
  DISPATCH_WORKER_POLL_MS: parseNumber(process.env.DISPATCH_WORKER_POLL_MS, 150),
  DISPATCH_MAX_BATCH_SIZE: parseNumber(process.env.DISPATCH_MAX_BATCH_SIZE, 2),
  BATCH_MAX_RESTAURANT_DISTANCE_KM: parseNumber(process.env.BATCH_MAX_RESTAURANT_DISTANCE_KM, 1.5),
  BATCH_MAX_DROPOFF_DISTANCE_KM: parseNumber(process.env.BATCH_MAX_DROPOFF_DISTANCE_KM, 3.0),

  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? '',
  OPENAI_MODEL: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? '',
  GEMINI_MODEL: process.env.GEMINI_MODEL ?? 'gemini-2.0-flash',

  RATE_LIMIT_WINDOW_MS: parseNumber(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  RATE_LIMIT_MAX_REQUESTS: parseNumber(process.env.RATE_LIMIT_MAX_REQUESTS, 600),
  RATE_LIMIT_LOCATION_MAX_REQUESTS: parseNumber(process.env.RATE_LIMIT_LOCATION_MAX_REQUESTS, 2400),
};

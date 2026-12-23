import type { NextFunction, Request, Response } from 'express';
import { Errors } from '../utils/errors.js';

interface Bucket {
  timestamps: number[];
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}

/**
 * Sliding-window in-memory rate limiter (BONUS feature).
 * Emits standard X-RateLimit-* headers and consistent 429 error envelope.
 * In a multi-node cluster this swaps cleanly to Redis sorted sets / Lua script.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const buckets = new Map<string, Bucket>();
  const prefix = options.keyPrefix ?? 'global';

  // Periodically prune stale buckets to keep memory bounded
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets.entries()) {
      bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
      if (bucket.timestamps.length === 0) buckets.delete(key);
    }
  }, Math.max(options.windowMs, 30_000));
  cleanupTimer.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (options.skip?.(req)) {
      next();
      return;
    }

    const identity =
      options.keyGenerator?.(req) ??
      req.user?.userId ??
      req.ip ??
      req.socket.remoteAddress ??
      'unknown';

    const key = `${prefix}:${identity}`;
    const now = Date.now();
    const cutoff = now - options.windowMs;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      buckets.set(key, bucket);
    }

    // Evict expired timestamps outside the sliding window
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    const remaining = Math.max(0, options.maxRequests - bucket.timestamps.length);
    const resetAt = Math.ceil((now + options.windowMs) / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining - 1)));
    res.setHeader('X-RateLimit-Reset', String(resetAt));

    if (bucket.timestamps.length >= options.maxRequests) {
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      next(Errors.tooManyRequests());
      return;
    }

    bucket.timestamps.push(now);
    next();
  };
}

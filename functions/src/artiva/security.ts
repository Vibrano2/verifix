import { NextFunction, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { ApiError } from './errors';

/**
 * Rate limiters + cron guard for the ported Artiva routes. Windows/maxima
 * and keying (IP, or IP+uid for quote/SOS) match the original backend's
 * express-rate-limit setup. In-memory per instance, like the original.
 */

interface Bucket { count: number; resetAt: number }

function makeLimiter(
  name: string,
  windowMs: number,
  max: number,
  code: string,
  keyByUid = false,
  message = 'Too many requests, please try again later.'
) {
  const buckets = new Map<string, Bucket>();
  return (req: any, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = keyByUid ? `${ip}:${req.user?.uid || 'anon'}` : ip;
    let bucket = buckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
      if (buckets.size > 10000) {
        for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
      }
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.status(429).json({ success: false, status: 429, error: message, message, code });
      return;
    }
    next();
  };
}

export const apiLimiter = makeLimiter('api', 15 * 60 * 1000, 300, 'RATE_LIMIT_EXCEEDED');
export const otpLimiter = makeLimiter('otp', 60 * 60 * 1000, 10, 'OTP_RATE_LIMIT_EXCEEDED');
export const authLimiter = makeLimiter('auth', 15 * 60 * 1000, 30, 'AUTH_RATE_LIMIT_EXCEEDED');
export const quoteLimiter = makeLimiter('quote', 60 * 60 * 1000, 30, 'QUOTE_RATE_LIMIT_EXCEEDED', true);
export const shareLinkLimiter = makeLimiter('share', 15 * 60 * 1000, 120, 'RATE_LIMIT_EXCEEDED');
export const sosLimiter = makeLimiter(
  'sos', 60 * 60 * 1000, 20, 'SOS_RATE_LIMITED', true,
  'Too many SOS requests. If you are in immediate danger, call 112.'
);

/** Cron guard: x-cron-secret matching CRON_SECRET, or an admin token. Fail closed. */
export function requireCronOrAdmin(req: any, res: Response, next: NextFunction): void {
  const secret = process.env.CRON_SECRET || '';
  const provided = req.headers['x-cron-secret'] || '';
  if (secret && provided) {
    const a = Buffer.from(String(provided));
    const b = Buffer.from(secret);
    if (a.length === b.length && timingSafeEqual(a, b)) return next();
    return next(new ApiError(401, 'Invalid cron secret', 'UNAUTHENTICATED'));
  }
  if (!req.headers.authorization) {
    return next(new ApiError(401, 'Cron secret or admin authentication required', 'UNAUTHENTICATED'));
  }
  // Lazy require avoids an auth<->security load cycle.
  const { requireAdmin } = require('./auth');
  return requireAdmin(req, res, next);
}

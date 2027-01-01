import type { RequestHandler } from 'express';
import { getAuthPool } from '../db.ts';
import { createRateLimitBucketKey } from './rateLimitKey.ts';

export function createRateLimitBucketKey(bucket: string, clientAddress: string, secret: string): string {
  if (!secret || secret.length < 32) {
    throw new Error('AUTH_RATE_LIMIT_HMAC_KEY must contain at least 32 characters.');
  }
  return createHmac('sha256', secret)
    .update(`${bucket}:${clientAddress}`, 'utf8')
    .digest('hex');
}

/**
 * Shared PostgreSQL fixed-window limiter. The upsert is atomic across app
 * instances; only a keyed HMAC of the client address is persisted.
 */
export function createAuthRateLimiter(
  bucket: string,
  limit: number,
  windowSeconds: number,
): RequestHandler {
  return async (req, res, next) => {
    const secret = process.env.AUTH_RATE_LIMIT_HMAC_KEY ?? '';
    let bucketKey: string;
    try {
      bucketKey = createRateLimitBucketKey(bucket, req.ip || 'unknown', secret);
      const result = await getAuthPool().query(
        `INSERT INTO public.auth_rate_limits(bucket_key,window_started_at,request_count,expires_at)
         VALUES ($1,now(),1,now()+($3::int * interval '1 second'))
         ON CONFLICT (bucket_key) DO UPDATE SET
           request_count = CASE
             WHEN auth_rate_limits.window_started_at <= now()-($3 * interval '1 second') THEN 1
             ELSE auth_rate_limits.request_count+1
           END,
           window_started_at = CASE
             WHEN auth_rate_limits.window_started_at <= now()-($3 * interval '1 second') THEN now()
             ELSE auth_rate_limits.window_started_at
           END,
           expires_at = CASE
             WHEN auth_rate_limits.window_started_at <= now()-($3 * interval '1 second')
               THEN now()+($3 * interval '1 second')
             ELSE auth_rate_limits.expires_at
           END
         RETURNING request_count,window_started_at,(request_count <= $2) AS within_limit`,
        [bucketKey, limit, windowSeconds],
      );
      const row = result.rows[0];
      if (!row.within_limit) {
        const resetAt = new Date(row.window_started_at).getTime() + windowSeconds * 1000;
        const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many sign-in requests. Please try again later.' });
        return;
      }
      next();
    } catch {
      res.status(503).json({ error: 'Authentication rate limiter unavailable.' });
    }
  };
}

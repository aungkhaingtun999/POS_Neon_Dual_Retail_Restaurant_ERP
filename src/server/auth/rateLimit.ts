import type { RequestHandler } from 'express';
import { getAuthPool } from '../db.ts';
import { createRateLimitBucketKey } from './rateLimitKey.ts';

let cleanupCounter = 0;

/**
 * Opportunistically prune expired authentication records in bounded batches.
 * Cleanup is best-effort and never delays or changes the limiter decision.
 */
function scheduleExpiredAuthRecordCleanup(): void {
  cleanupCounter += 1;
  if (cleanupCounter % 100 !== 0) return;

  void getAuthPool().query(
    `WITH expired_limits AS (
       SELECT bucket_key
         FROM public.auth_rate_limits
        WHERE expires_at <= now()
        ORDER BY expires_at
        LIMIT 500
     ), deleted_limits AS (
       DELETE FROM public.auth_rate_limits AS limits
        USING expired_limits
        WHERE limits.bucket_key = expired_limits.bucket_key
       RETURNING 1
     ), expired_oauth AS (
       SELECT state_hash
         FROM public.auth_oauth_transactions
        WHERE expires_at <= now() - interval '1 day'
        ORDER BY expires_at
        LIMIT 500
     ), deleted_oauth AS (
       DELETE FROM public.auth_oauth_transactions AS oauth
        USING expired_oauth
        WHERE oauth.state_hash = expired_oauth.state_hash
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM deleted_limits) AS rate_limit_rows_deleted,
            (SELECT count(*) FROM deleted_oauth) AS oauth_rows_deleted`,
  ).catch(() => undefined);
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
      scheduleExpiredAuthRecordCleanup();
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

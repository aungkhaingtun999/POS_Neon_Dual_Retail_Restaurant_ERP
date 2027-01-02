import { createHmac } from 'node:crypto';

export function createRateLimitBucketKey(bucket: string, clientAddress: string, secret: string): string {
  if (!secret || secret.length < 32) {
    throw new Error('AUTH_RATE_LIMIT_HMAC_KEY must contain at least 32 characters.');
  }
  return createHmac('sha256', secret)
    .update(`${bucket}:${clientAddress}`, 'utf8')
    .digest('hex');
}

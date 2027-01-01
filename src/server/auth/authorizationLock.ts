import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

/**
 * Derive one stable, namespaced 64-bit advisory-lock key per immutable user ID.
 * A hash collision can only serialize unrelated users; it cannot bypass a lock.
 * Never use client-provided lock keys or expose the derived key to clients.
 */
export function authorizationLockKey(userId: string): string {
  if (!userId || userId.trim().length === 0) {
    throw new Error('A verified user ID is required for authorization locking.');
  }
  const digest = createHash('sha256')
    .update('pos-neon:authorization-user:v1:', 'utf8')
    .update(userId, 'utf8')
    .digest();
  return digest.readBigInt64BE(0).toString(10);
}

/**
 * Acquire the per-user lock for the lifetime of the caller's transaction.
 * The caller must use the Business database pool and keep this transaction
 * open until all protected work and any coordinated Auth-pool revalidation
 * have completed. Every authorization mutation must use the same key.
 */
export async function acquireUserAuthorizationLock(
  client: Pick<PoolClient, 'query'>,
  userId: string,
): Promise<void> {
  const key = authorizationLockKey(userId);
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [key]);
}

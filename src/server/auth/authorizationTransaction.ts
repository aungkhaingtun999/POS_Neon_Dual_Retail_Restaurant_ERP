import type { PoolClient } from 'pg';

/**
 * End a read-only Auth transaction after the protected Business transaction has
 * committed. A failed cleanup must never turn an already-committed Business
 * operation into an application-level failure. Destroy the Auth connection so
 * PostgreSQL releases any row-share locks if ROLLBACK cannot be confirmed.
 *
 * Returns true when the caller must not release the client again.
 */
export async function finishReadOnlyAuthorizationTransaction(
  client: Pick<PoolClient, 'query' | 'release'>,
): Promise<boolean> {
  try {
    await client.query('ROLLBACK');
    return false;
  } catch {
    client.release(true);
    return true;
  }
}

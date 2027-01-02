import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from './authorizationPrincipal.ts';
import { finishReadOnlyAuthorizationTransaction } from './authorizationTransaction.ts';

export class PlatformOwnerAuthorizationError extends Error {
  constructor(
    message: string,
    readonly statusCode: 401 | 403,
  ) {
    super(message);
    this.name = 'PlatformOwnerAuthorizationError';
  }
}

/**
 * Revalidate the exact live session, active user, and App Owner ledger row.
 *
 * The Auth DB transaction holds FOR SHARE locks on all three records while
 * work() runs. A concurrent session revocation, user suspension, or App Owner
 * revocation therefore cannot commit until the protected callback finishes.
 *
 * The callback must commit its protected Business DB transaction before it
 * returns. This helper never writes to either database.
 */
export async function runWithPlatformOwnerAuthorization<T>(
  principal: AuthorizationPrincipal,
  authClient: Pick<PoolClient, 'query' | 'release'>,
  work: (authClient: Pick<PoolClient, 'query' | 'release'>) => Promise<T>,
  onClientDestroyed?: () => void,
  commitAuthTransaction = false,
): Promise<T> {
  if (!principal?.userId || !principal.googleSub || !principal.sessionTokenHash) {
    throw new PlatformOwnerAuthorizationError('A verified App Owner session is required.', 401);
  }

  let transactionOpen = false;
  try {
    await authClient.query('BEGIN');
    transactionOpen = true;

    const session = await authClient.query(
      `SELECT s.id AS session_id
         FROM public.auth_sessions s
         JOIN public.app_users u ON u.id=s.user_id
        WHERE s.session_token_hash=$1
          AND s.user_id=$2
          AND u.google_sub=$3
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
          AND u.status='active'
        FOR SHARE OF s,u`,
      [principal.sessionTokenHash, principal.userId, principal.googleSub],
    );
    if (!session.rowCount) {
      throw new PlatformOwnerAuthorizationError('Session is expired, revoked, or inactive.', 401);
    }

    const owner = await authClient.query(
      `SELECT id
         FROM public.platform_owner_authorizations
        WHERE user_id=$1 AND status='active'
        FOR SHARE`,
      [principal.userId],
    );
    if (!owner.rowCount) {
      throw new PlatformOwnerAuthorizationError('Active App Owner authorization is required.', 403);
    }

    const result = await work(authClient);
    // The callback has already committed its protected Business transaction.
    // Read-only authorization callers roll back; the narrowly scoped owner
    // membership writer explicitly commits its Auth-side membership insert.
    if (commitAuthTransaction) {
      try {
        await authClient.query('COMMIT');
        transactionOpen = false;
      } catch (error) {
        authClient.release(true);
        transactionOpen = false;
        onClientDestroyed?.();
        throw error;
      }
    } else {
      const clientDestroyed = await finishReadOnlyAuthorizationTransaction(authClient);
      transactionOpen = false;
      if (clientDestroyed) onClientDestroyed?.();
    }
    return result;
  } catch (error) {
    if (transactionOpen) {
      const clientDestroyed = await finishReadOnlyAuthorizationTransaction(authClient);
      transactionOpen = false;
      if (clientDestroyed) onClientDestroyed?.();
    }
    throw error;
  }
}

/** Production entry point: use the dedicated Auth DB identity, never DATABASE_URL. */
export async function withActivePlatformOwnerAuthorization<T>(
  principal: AuthorizationPrincipal,
  work: (authClient: Pick<PoolClient, 'query' | 'release'>) => Promise<T>,
  commitAuthTransaction = false,
): Promise<T> {
  // Defer DB module initialization so the pure transaction helper can be unit-tested without DATABASE_URL.
  const { getAuthPool } = await import('../db.ts');
  const client = await getAuthPool().connect();
  let clientDestroyed = false;
  try {
    return await runWithPlatformOwnerAuthorization(
      principal,
      client,
      work,
      () => { clientDestroyed = true; },
      commitAuthTransaction,
    );
  } finally {
    if (!clientDestroyed) client.release();
  }
}

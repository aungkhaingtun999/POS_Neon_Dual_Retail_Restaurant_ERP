import type { Pool, PoolClient } from 'pg';
import { acquireUserAuthorizationLock } from './authorizationLock.ts';

/**
 * Revoke one opaque session while holding the same Business-database user lock
 * used by protected tenant operations. The initial lookup only discovers the
 * immutable user ID; the session is re-read and locked authoritatively after
 * acquiring the Business lock.
 *
 * Returns false when the session is already absent/revoked. Throws on database
 * failure so callers cannot mistake cookie clearing for confirmed revocation.
 */
export async function revokeSessionWithAuthorizationLock(
  sessionTokenHash: string,
  businessPool: Pick<Pool, 'connect'>,
  authPool: Pick<Pool, 'query' | 'connect'>,
): Promise<boolean> {
  if (!sessionTokenHash || sessionTokenHash.trim().length === 0) {
    throw new Error('A session token hash is required.');
  }

  const lookup = await authPool.query(
    'SELECT user_id FROM public.auth_sessions WHERE session_token_hash=$1 AND revoked_at IS NULL',
    [sessionTokenHash],
  );
  const userId = lookup.rows[0]?.user_id as string | undefined;
  if (!userId) return false;

  const businessClient = await businessPool.connect();
  let authClient: PoolClient | null = null;
  let businessOpen = false;
  let authOpen = false;
  try {
    await businessClient.query('BEGIN');
    businessOpen = true;
    await acquireUserAuthorizationLock(businessClient, userId);

    authClient = await authPool.connect();
    await authClient.query('BEGIN');
    authOpen = true;
    const current = await authClient.query(
      `SELECT id,user_id
         FROM public.auth_sessions
        WHERE session_token_hash=$1
          AND user_id=$2
          AND revoked_at IS NULL
          AND expires_at > now()
        FOR UPDATE`,
      [sessionTokenHash, userId],
    );

    if (!current.rowCount) {
      await authClient.query('COMMIT');
      authOpen = false;
      await businessClient.query('COMMIT');
      businessOpen = false;
      return false;
    }

    const revoked = await authClient.query(
      `UPDATE public.auth_sessions
          SET revoked_at=now()
        WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL
        RETURNING id`,
      [current.rows[0].id, userId],
    );
    if (revoked.rowCount !== 1) {
      throw new Error('Session revocation could not be confirmed.');
    }

    // Commit the Auth mutation before releasing the Business serialization lock.
    await authClient.query('COMMIT');
    authOpen = false;
    await businessClient.query('COMMIT');
    businessOpen = false;
    return true;
  } catch (error) {
    if (authOpen && authClient) await authClient.query('ROLLBACK').catch(() => undefined);
    if (businessOpen) await businessClient.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    authClient?.release();
    businessClient.release();
  }
}

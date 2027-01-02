import type { PoolClient } from 'pg';

export interface ApprovedTenantOwner {
  readonly userId: string;
  readonly email: string;
}

/**
 * Resolve an App-Owner-selected email to a canonical, active, verified Auth
 * identity. Caller must already hold a transaction-time App Owner lock.
 */
export async function resolveApprovedTenantOwner(
  client: Pick<PoolClient, 'query'>,
  rawEmail: string,
): Promise<ApprovedTenantOwner> {
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid tenant-owner email is required.');
  }
  const result = await client.query<{ id: string; email: string }>(
    `SELECT id,email
       FROM public.app_users
      WHERE lower(email)=lower($1)
        AND email_verified=true
        AND status='active'
      FOR SHARE`,
    [email],
  );
  if (!result.rowCount) {
    throw new Error('The selected tenant owner must have an active, verified Google account.');
  }
  if (result.rowCount !== 1) {
    throw new Error('Tenant-owner identity resolution was ambiguous; manual review is required.');
  }
  return Object.freeze({
    userId: result.rows[0].id,
    email: result.rows[0].email.trim().toLowerCase(),
  });
}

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
  allowedExistingTenantId: string | null = null,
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
        AND NOT EXISTS (
          SELECT 1
            FROM public.tenant_memberships membership
           WHERE membership.user_id=public.app_users.id
             AND membership.status='active'
             AND ($2::text IS NULL OR membership.tenant_id<>$2)
        )
      FOR SHARE`,
    [email, allowedExistingTenantId],
  );
  if (!result.rowCount) {
    throw new Error('The selected tenant owner must have an active, verified Google account and no other active tenant membership.');
  }
  if (result.rowCount !== 1) {
    throw new Error('Tenant-owner identity resolution was ambiguous; manual review is required.');
  }
  return Object.freeze({
    userId: result.rows[0].id,
    email: result.rows[0].email.trim().toLowerCase(),
  });
}

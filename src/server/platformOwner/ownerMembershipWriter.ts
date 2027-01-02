import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import {
  PlatformOwnerAuthorizationError,
  runWithPlatformOwnerAuthorization,
  withActivePlatformOwnerAuthorization,
} from '../auth/platformOwnerAuthorization.ts';

export interface CommittedTenantOwner {
  /** Canonical tenant ID returned by the committed Business DB transaction. */
  readonly tenantId: string;
  /** app_users.id resolved server-side and verified against tenants.owner_user_id. */
  readonly tenantOwnerUserId: string;
}

export interface OwnerMembershipResult {
  readonly membershipId: string;
  readonly tenantId: string;
  readonly tenantOwnerUserId: string;
  readonly created: boolean;
}

/**
 * Commit the Business tenant/subscription first, then add its active owner
 * membership while the exact App Owner session and authorization rows remain
 * locked in the Auth transaction.
 *
 * businessCommit must use a Business DB transaction and must resolve the target
 * owner from server-side app_users, verifying tenants.owner_user_id. No target
 * owner identity is accepted from the request body.
 */
export async function provisionOwnerMembershipAfterBusinessCommit(
  principal: AuthorizationPrincipal,
  authClient: Pick<PoolClient, 'query' | 'release'>,
  expectedTenantId: string,
  businessCommit: () => Promise<CommittedTenantOwner>,
): Promise<OwnerMembershipResult> {
  if (!expectedTenantId || expectedTenantId.trim() !== expectedTenantId) {
    throw new Error('A canonical tenant ID is required.');
  }

  return runWithPlatformOwnerAuthorization(principal, authClient, async (lockedAuthClient) => {
    // The callback contract requires the Business transaction to COMMIT before
    // it returns. No Auth membership row is written before that point.
    const committed = await businessCommit();
    if (committed.tenantId !== expectedTenantId
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(committed.tenantOwnerUserId)) {
      throw new Error('Committed tenant owner evidence is invalid or does not match the requested tenant.');
    }

    await lockedAuthClient.query(
      "SELECT set_config('app.current_user_id', $1, true)",
      [principal.userId],
    );

    const inserted = await lockedAuthClient.query(
      `INSERT INTO public.tenant_memberships
         (tenant_id,user_id,role,status,approved_by,approved_at)
       VALUES ($1,$2,'owner','active',$3,now())
       ON CONFLICT (tenant_id,user_id) DO NOTHING
       RETURNING id`,
      [committed.tenantId, committed.tenantOwnerUserId, principal.userId],
    );
    if (inserted.rowCount) {
      return {
        membershipId: inserted.rows[0].id as string,
        tenantId: committed.tenantId,
        tenantOwnerUserId: committed.tenantOwnerUserId,
        created: true,
      };
    }

    // A retry may find the exact membership already committed. It may replay
    // only an active owner membership approved by this same App Owner.
    const existing = await lockedAuthClient.query(
      `SELECT id
         FROM public.tenant_memberships
        WHERE tenant_id=$1 AND user_id=$2
          AND role='owner' AND status='active'
          AND approved_by=$3 AND approved_at IS NOT NULL
        FOR SHARE`,
      [committed.tenantId, committed.tenantOwnerUserId, principal.userId],
    );
    if (!existing.rowCount) {
      throw new PlatformOwnerAuthorizationError(
        'A conflicting tenant membership exists; manual reconciliation is required.',
        403,
      );
    }
    return {
      membershipId: existing.rows[0].id as string,
      tenantId: committed.tenantId,
      tenantOwnerUserId: committed.tenantOwnerUserId,
      created: false,
    };
  }, undefined, true);
}


/** Production entry point: obtains only the dedicated Auth pool. */
export async function provisionOwnerMembership(
  principal: AuthorizationPrincipal,
  expectedTenantId: string,
  businessCommit: () => Promise<CommittedTenantOwner>,
): Promise<OwnerMembershipResult> {
  return withActivePlatformOwnerAuthorization(principal, (authClient) =>
    provisionOwnerMembershipAfterBusinessCommit(
      principal,
      authClient,
      expectedTenantId,
      businessCommit,
    ));
}

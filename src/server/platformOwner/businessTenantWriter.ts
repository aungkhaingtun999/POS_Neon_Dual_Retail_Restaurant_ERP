import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { CanonicalProvisioningRequest } from './provisioningRequest.ts';
import type { ApprovedTenantOwner } from '../auth/tenantOwnerApproval.ts';

export interface BusinessTenantCommitResult {
  readonly tenantId: string;
  readonly tenantOwnerUserId: string;
}

interface ExistingProvisioningRow {
  tenant_id: string;
  business_name: string;
  owner_user_id: string;
  owner_email: string;
  business_type: string;
  tier: string;
  cycle: string;
  unit_price_minor: string;
  currency: string;
  region: string;
}

export class BusinessTenantProvisioningConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BusinessTenantProvisioningConflictError';
  }
}

function assertExistingRequestMatches(
  row: ExistingProvisioningRow,
  request: CanonicalProvisioningRequest,
  owner: ApprovedTenantOwner,
): void {
  const matches = row.business_name === request.businessName
    && row.owner_user_id === owner.userId
    && row.owner_email.trim().toLowerCase() === owner.email
    && row.business_type === request.businessType
    && row.tier === request.tier
    && row.cycle === request.cycle
    && row.unit_price_minor === String(request.unitPriceMinor)
    && row.currency.trim() === request.currency
    && row.region === request.region;
  if (!matches) {
    throw new BusinessTenantProvisioningConflictError(
      'The provisioning idempotency key is already bound to different tenant or subscription details.',
    );
  }
}

/**
 * Caller owns the Business transaction. This function uses only the dedicated
 * provisioner connection and assumes the transaction has already begun.
 */
export async function ensureBusinessTenantWithClient(
  client: Pick<PoolClient, 'query'>,
  request: CanonicalProvisioningRequest,
  owner: ApprovedTenantOwner,
  createTenantId: () => string = () => `store_${randomUUID().replaceAll('-', '')}`,
): Promise<BusinessTenantCommitResult> {
  const subscriptionKey = `tenant-provision:${request.idempotencyKey}`;
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [subscriptionKey],
  );

  // The unique subscription idempotency key is the recovery anchor. It is
  // committed atomically with the tenant row, so a retry either finds both or
  // safely starts a new transaction after a complete rollback.
  const existing = await client.query<ExistingProvisioningRow>(
    `SELECT t.tenant_id,t.business_name,t.owner_user_id,t.owner_email,
            t.business_type,t.tier::text AS tier,
            s.cycle::text AS cycle,s.unit_price_minor::text AS unit_price_minor,
            s.currency::text AS currency,t.region
       FROM public.subscriptions s
       JOIN public.tenants t ON t.tenant_id=s.tenant_id
      WHERE s.idempotency_key=$1
      FOR UPDATE OF s,t`,
    [subscriptionKey],
  );
  if (existing.rowCount) {
    if (existing.rowCount !== 1) {
      throw new BusinessTenantProvisioningConflictError('Provisioning idempotency key is not unique; manual reconciliation is required.');
    }
    assertExistingRequestMatches(existing.rows[0], request, owner);
    return {
      tenantId: existing.rows[0].tenant_id,
      tenantOwnerUserId: existing.rows[0].owner_user_id,
    };
  }

  // Never silently adopt an older or partially-created tenant by email. That
  // case requires an explicit App Owner reconciliation decision.
  const ownerTenant = await client.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM public.tenants WHERE lower(owner_email)=lower($1) FOR UPDATE',
    [owner.email],
  );
  if (ownerTenant.rowCount) {
    throw new BusinessTenantProvisioningConflictError(
      'This owner email already belongs to a tenant. Re-registration or legacy adoption requires explicit reconciliation.',
    );
  }

  const tenantId = createTenantId();
  if (!/^store_[0-9a-f]{32}$/i.test(tenantId)) {
    throw new Error('Tenant ID generator returned an invalid independent Store ID.');
  }

  const tenant = await client.query<{ tenant_id: string }>(
    `INSERT INTO public.tenants
       (tenant_id,business_name,owner_user_id,owner_email,business_type,tier,currency,region)
     VALUES ($1,$2,$3,$4,$5,$6::billing_tier,$7,$8)
     RETURNING tenant_id`,
    [
      tenantId,
      request.businessName,
      owner.userId,
      owner.email,
      request.businessType,
      request.tier,
      request.currency,
      request.region,
    ],
  );
  if (tenant.rowCount !== 1 || tenant.rows[0].tenant_id !== tenantId) {
    throw new Error('Business tenant insert did not return the expected Store ID.');
  }

  const subscription = await client.query<{ id: string }>(
    `INSERT INTO public.subscriptions
       (tenant_id,tier,cycle,auto_renew,unit_price_minor,currency,
        current_period_start,current_period_end,idempotency_key)
     VALUES (
       $1,$2::billing_tier,$3::billing_cycle,$4,$5,$6,
       now(),
       now() + CASE WHEN $3::billing_cycle='annual'
                    THEN interval '1 year' ELSE interval '1 month' END,
       $7
     )
     RETURNING id`,
    [
      tenantId,
      request.tier,
      request.cycle,
      request.tier !== 'free',
      request.unitPriceMinor,
      request.currency,
      subscriptionKey,
    ],
  );
  if (subscription.rowCount !== 1) {
    throw new Error('Subscription insert did not return exactly one row.');
  }

  return { tenantId, tenantOwnerUserId: owner.userId };
}

/** Production boundary: dedicated PROVISIONING_DATABASE_URL, never DATABASE_URL. */
export async function ensureBusinessTenant(
  request: CanonicalProvisioningRequest,
  owner: ApprovedTenantOwner,
): Promise<BusinessTenantCommitResult> {
  const { getProvisioningPool } = await import('../db.ts');
  const client = await getProvisioningPool().connect();
  let transactionOpen = false;
  let destroyClient = false;
  let commitAttempted = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const result = await ensureBusinessTenantWithClient(client, request, owner);
    commitAttempted = true;
    await client.query('COMMIT');
    transactionOpen = false;
    return result;
  } catch (error) {
    if (commitAttempted) destroyClient = true;
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }
      transactionOpen = false;
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
      throw new BusinessTenantProvisioningConflictError(
        'A tenant owner or subscription idempotency conflict was detected; manual reconciliation is required.',
      );
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

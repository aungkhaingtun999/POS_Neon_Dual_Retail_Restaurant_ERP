import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import { withActivePlatformOwnerAuthorization } from '../auth/platformOwnerAuthorization.ts';
import { resolveApprovedTenantOwner, type ApprovedTenantOwner } from '../auth/tenantOwnerApproval.ts';
import { ensureBusinessTenant as ensureBusinessTenantInNeon } from './businessTenantWriter.ts';
import {
  canonicalizeProvisioningRequest,
  provisioningPayloadHash,
  type CanonicalProvisioningRequest,
} from './provisioningRequest.ts';
import {
  createOrLockProvisioningRequest,
  recordBusinessCommit,
  recordMembershipCommit,
  recordProvisioningCompleted,
  recordProvisioningFailure,
  type ProvisioningLedgerSnapshot,
} from './provisioningLedgerRepository.ts';

export interface EnsuredBusinessTenant {
  readonly tenantId: string;
  readonly tenantOwnerUserId: string;
}

export interface ProvisioningOrchestrationResult {
  readonly tenantId: string;
  readonly tenantOwnerUserId: string;
  readonly membershipId: string;
  readonly created: boolean;
  readonly ledger: ProvisioningLedgerSnapshot;
}

export type EnsureBusinessTenant = (
  request: CanonicalProvisioningRequest,
  approvedOwner: ApprovedTenantOwner,
  existingTenantId: string | null,
) => Promise<EnsuredBusinessTenant>;

export type AuthTransactionRunner = <T>(
  principal: AuthorizationPrincipal,
  work: (client: Pick<PoolClient, 'query'>) => Promise<T>,
) => Promise<T>;

const productionAuthTransaction: AuthTransactionRunner = (principal, work) =>
  withActivePlatformOwnerAuthorization(principal, work, true);

async function setOwnerRlsContext(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
): Promise<void> {
  await client.query(
    "SELECT set_config('app.current_user_id', $1, true)",
    [principal.userId],
  );
}

function safeFailureCode(error: unknown, phase: 'business' | 'business_evidence' | 'membership' | 'completion'): {
  state: 'retryable_failure' | 'reconciliation_required';
  code: string;
} {
  const message = error instanceof Error ? error.message : '';
  if (/identity changed|conflicting tenant membership|inconsistent tenant-owner evidence/i.test(message)) {
    return { state: 'reconciliation_required', code: 'identity_or_membership_conflict' };
  }
  return {
    state: 'retryable_failure',
    code: phase === 'business' ? 'business_provisioning_failed'
      : phase === 'business_evidence' ? 'business_evidence_write_failed'
      : phase === 'membership' ? 'membership_provisioning_failed'
      : 'completion_record_failed',
  };
}

async function annotateProvisioningFailure(
  principal: AuthorizationPrincipal,
  idempotencyKey: string,
  error: unknown,
  phase: 'business' | 'business_evidence' | 'membership' | 'completion',
  runAuthTransaction: AuthTransactionRunner,
): Promise<void> {
  const failure = safeFailureCode(error, phase);
  try {
    await runAuthTransaction(principal, async (client) => {
      await setOwnerRlsContext(client, principal);
      await recordProvisioningFailure(
        client, principal, idempotencyKey, failure.state, failure.code,
      );
    });
  } catch {
    // Authorization may have been revoked or the annotation transaction may
    // be unavailable. Never mask the original phase error or write raw details.
  }
}

async function insertOrReplayOwnerMembership(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  tenantId: string,
  tenantOwnerUserId: string,
): Promise<{ membershipId: string; created: boolean }> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.tenant_memberships
       (tenant_id,user_id,role,status,approved_by,approved_at)
     VALUES ($1,$2,'owner','active',$3,now())
     ON CONFLICT (tenant_id,user_id) DO NOTHING
     RETURNING id`,
    [tenantId, tenantOwnerUserId, principal.userId],
  );
  if (inserted.rowCount) return { membershipId: inserted.rows[0].id, created: true };

  const existing = await client.query<{ id: string }>(
    `SELECT id
       FROM public.tenant_memberships
      WHERE tenant_id=$1 AND user_id=$2
        AND role='owner' AND status='active'
        AND approved_by=$3 AND approved_at IS NOT NULL
      FOR SHARE`,
    [tenantId, tenantOwnerUserId, principal.userId],
  );
  if (!existing.rowCount) {
    throw new Error('A conflicting tenant membership exists; manual reconciliation is required.');
  }
  return { membershipId: existing.rows[0].id, created: false };
}

/**
 * Cross-database provisioning saga. Each Auth phase is independently
 * authorized and committed. Business writes are delegated to an idempotent
 * callback keyed by the canonical idempotency key; it must return the same
 * tenant on retry rather than create a duplicate.
 */
export async function provisionTenantWithOwnerMembership(
  principal: AuthorizationPrincipal,
  rawRequest: unknown,
  ensureBusinessTenant: EnsureBusinessTenant = ensureBusinessTenantInNeon,
  runAuthTransaction: AuthTransactionRunner = productionAuthTransaction,
): Promise<ProvisioningOrchestrationResult> {
  const request = canonicalizeProvisioningRequest(rawRequest);
  const payloadHash = provisioningPayloadHash(request);

  // Phase 1: durably claim/lock the request before any Business write.
  const { ledger: initial, approvedOwner } = await runAuthTransaction(
    principal,
    async (client) => {
      await setOwnerRlsContext(client, principal);
      const ledger = await createOrLockProvisioningRequest(client, principal, request, payloadHash);
      const owner = await resolveApprovedTenantOwner(
        client,
        request.tenantOwnerEmail,
        ledger.tenantId,
      );
      return { ledger, approvedOwner: owner };
    },
  );

  if (initial.state === 'terminal_failure') {
    throw new Error('This provisioning request is terminal and cannot be resumed.');
  }

  // Phase 2: ensure or recover the Business tenant. The callback MUST be
  // idempotent by request.idempotencyKey, including uncertain commit retries.
  let business: EnsuredBusinessTenant;
  try {
    business = await ensureBusinessTenant(request, approvedOwner, initial.tenantId);
    if (!business.tenantId || business.tenantId.trim() !== business.tenantId
      || (initial.tenantId !== null && initial.tenantId !== business.tenantId)
      || business.tenantOwnerUserId !== approvedOwner.userId) {
      throw new Error('Business tenant recovery returned inconsistent tenant-owner evidence.');
    }
  } catch (error) {
    await annotateProvisioningFailure(principal, request.idempotencyKey, error, 'business', runAuthTransaction);
    throw error;
  }

  // Phase 3: persist Business commit evidence independently. If this commit
  // is uncertain, a retry re-runs the idempotent Business ensure callback.
  let businessLedger: ProvisioningLedgerSnapshot;
  try {
    businessLedger = await runAuthTransaction(
      principal,
      async (client) => {
        await setOwnerRlsContext(client, principal);
        return recordBusinessCommit(client, principal, request.idempotencyKey, business.tenantId);
      },
    );
  } catch (error) {
    await annotateProvisioningFailure(principal, request.idempotencyKey, error, 'business_evidence', runAuthTransaction);
    throw error;
  }

  // Phase 4: membership and its ledger marker share one Auth transaction.
  let membership: { membershipId: string; created: boolean };
  try {
    membership = await runAuthTransaction(
      principal,
      async (client) => {
      await setOwnerRlsContext(client, principal);
      const currentOwner = await resolveApprovedTenantOwner(
        client,
        request.tenantOwnerEmail,
        business.tenantId,
      );
      if (currentOwner.userId !== approvedOwner.userId) {
        throw new Error('Approved tenant-owner identity changed during provisioning; reconciliation is required.');
      }
      const result = await insertOrReplayOwnerMembership(
        client,
        principal,
        business.tenantId,
        currentOwner.userId,
      );
      await recordMembershipCommit(client, principal, request.idempotencyKey, business.tenantId);
        return result;
      },
    );
  } catch (error) {
    await annotateProvisioningFailure(principal, request.idempotencyKey, error, 'membership', runAuthTransaction);
    throw error;
  }

  // Phase 5: completion is an idempotent, separately authorized ledger update.
  let completed: ProvisioningLedgerSnapshot;
  try {
    completed = await runAuthTransaction(
      principal,
      async (client) => {
        await setOwnerRlsContext(client, principal);
        return recordProvisioningCompleted(client, principal, request.idempotencyKey);
      },
    );
  } catch (error) {
    await annotateProvisioningFailure(principal, request.idempotencyKey, error, 'completion', runAuthTransaction);
    throw error;
  }

  return {
    tenantId: business.tenantId,
    tenantOwnerUserId: business.tenantOwnerUserId,
    membershipId: membership.membershipId,
    created: membership.created,
    ledger: completed ?? businessLedger,
  };
}

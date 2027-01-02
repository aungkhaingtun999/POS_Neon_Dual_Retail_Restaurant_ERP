import type { PoolClient, QueryResultRow } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import type { CanonicalProvisioningRequest } from './provisioningRequest.ts';
import { assertSameProvisioningPayload } from './provisioningRequest.ts';
import {
  isProvisioningState,
  type ProvisioningState,
} from './provisioningStateMachine.ts';

export interface ProvisioningLedgerSnapshot {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly requestedBy: string;
  readonly state: ProvisioningState;
  readonly tenantId: string | null;
  readonly businessCommittedAt: Date | null;
  readonly membershipCommittedAt: Date | null;
  readonly completedAt: Date | null;
  readonly lastErrorCode: string | null;
}

interface LedgerRow extends QueryResultRow {
  id: string;
  idempotency_key: string;
  payload_hash: string;
  requested_by: string;
  state: string;
  tenant_id: string | null;
  business_committed_at: Date | null;
  membership_committed_at: Date | null;
  completed_at: Date | null;
  last_error_code: string | null;
}

export class ProvisioningLedgerConflictError extends Error {
  constructor(message = 'Provisioning request conflicts with existing durable state.') {
    super(message);
    this.name = 'ProvisioningLedgerConflictError';
  }
}

export class ProvisioningLedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisioningLedgerInvariantError';
  }
}

function mapRow(row: LedgerRow): ProvisioningLedgerSnapshot {
  if (!isProvisioningState(row.state)) {
    throw new ProvisioningLedgerInvariantError('Ledger contains an unknown provisioning state.');
  }
  return Object.freeze({
    id: row.id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash.trim(),
    requestedBy: row.requested_by,
    state: row.state,
    tenantId: row.tenant_id,
    businessCommittedAt: row.business_committed_at,
    membershipCommittedAt: row.membership_committed_at,
    completedAt: row.completed_at,
    lastErrorCode: row.last_error_code,
  });
}

const RETURNING = `id,idempotency_key,payload_hash,requested_by,state,tenant_id,
  business_committed_at,membership_committed_at,completed_at,last_error_code`;

/**
 * All functions in this module require a caller-owned Auth transaction and a
 * connection already authorized by runWithPlatformOwnerAuthorization.
 * They never BEGIN/COMMIT/ROLLBACK and never acquire a pool themselves.
 */
export async function createOrLockProvisioningRequest(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  request: CanonicalProvisioningRequest,
  payloadHash: string,
): Promise<ProvisioningLedgerSnapshot> {
  if (!/^[a-f0-9]{64}$/.test(payloadHash)) {
    throw new ProvisioningLedgerInvariantError('A server-computed SHA-256 payload hash is required.');
  }
  const inserted = await client.query<LedgerRow>(
    `INSERT INTO public.platform_owner_provisioning_requests
       (idempotency_key,payload_hash,requested_by,state)
     VALUES ($1,$2,$3,'requested')
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING ${RETURNING}`,
    [request.idempotencyKey, payloadHash, principal.userId],
  );
  if (inserted.rowCount) return mapRow(inserted.rows[0]);

  // A concurrent INSERT waits on the unique key. Lock the canonical row before
  // reading any state so every retry is serialized with evidence transitions.
  const existing = await client.query<LedgerRow>(
    `SELECT ${RETURNING}
       FROM public.platform_owner_provisioning_requests
      WHERE idempotency_key=$1
      FOR UPDATE`,
    [request.idempotencyKey],
  );
  if (!existing.rowCount) {
    // Do not reveal whether a different App Owner owns the idempotency key.
    throw new ProvisioningLedgerConflictError();
  }
  const snapshot = mapRow(existing.rows[0]);
  if (snapshot.requestedBy !== principal.userId) {
    throw new ProvisioningLedgerConflictError();
  }
  try {
    assertSameProvisioningPayload(snapshot.payloadHash, payloadHash);
  } catch {
    throw new ProvisioningLedgerConflictError('Idempotency key was reused with a different provisioning payload.');
  }
  return snapshot;
}

async function lockRequest(
  client: Pick<PoolClient, 'query'>,
  idempotencyKey: string,
  requestedBy: string,
): Promise<ProvisioningLedgerSnapshot> {
  const result = await client.query<LedgerRow>(
    `SELECT ${RETURNING}
       FROM public.platform_owner_provisioning_requests
      WHERE idempotency_key=$1 AND requested_by=$2
      FOR UPDATE`,
    [idempotencyKey, requestedBy],
  );
  if (!result.rowCount) throw new ProvisioningLedgerConflictError();
  return mapRow(result.rows[0]);
}

function requireErrorCode(code: string): string {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(code)) {
    throw new ProvisioningLedgerInvariantError('Error code must be a normalized lowercase identifier.');
  }
  return code;
}

/** Record Business DB commit evidence only after that transaction has committed. */
export async function recordBusinessCommit(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  idempotencyKey: string,
  tenantId: string,
): Promise<ProvisioningLedgerSnapshot> {
  if (!tenantId || tenantId.trim() !== tenantId) {
    throw new ProvisioningLedgerInvariantError('A canonical committed tenant ID is required.');
  }
  const current = await lockRequest(client, idempotencyKey, principal.userId);
  if (current.state === 'terminal_failure') {
    throw new ProvisioningLedgerInvariantError('Terminal provisioning records cannot be resumed.');
  }
  if (current.membershipCommittedAt || current.completedAt) {
    if (current.tenantId !== tenantId) throw new ProvisioningLedgerConflictError();
    return current;
  }
  if (current.tenantId && current.tenantId !== tenantId) {
    throw new ProvisioningLedgerConflictError('A different tenant is already recorded for this request.');
  }
  if (current.tenantId === tenantId && current.businessCommittedAt) return current;

  const updated = await client.query<LedgerRow>(
    `UPDATE public.platform_owner_provisioning_requests
        SET tenant_id=$3,
            business_committed_at=COALESCE(business_committed_at,now()),
            state='business_committed',
            last_error_code=NULL,
            updated_at=now()
      WHERE idempotency_key=$1 AND requested_by=$2
      RETURNING ${RETURNING}`,
    [idempotencyKey, principal.userId, tenantId],
  );
  return mapRow(updated.rows[0]);
}

/**
 * Call in the SAME Auth transaction as tenant_memberships INSERT. This makes
 * membership and its ledger evidence atomic, including exact idempotent replay.
 */
export async function recordMembershipCommit(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  idempotencyKey: string,
  tenantId: string,
): Promise<ProvisioningLedgerSnapshot> {
  const current = await lockRequest(client, idempotencyKey, principal.userId);
  if (!current.businessCommittedAt || current.tenantId !== tenantId) {
    throw new ProvisioningLedgerInvariantError('Membership evidence requires the matching committed Business tenant.');
  }
  if (current.completedAt || current.membershipCommittedAt) return current;
  const updated = await client.query<LedgerRow>(
    `UPDATE public.platform_owner_provisioning_requests
        SET membership_committed_at=now(),
            state='membership_committed',
            last_error_code=NULL,
            updated_at=now()
      WHERE idempotency_key=$1 AND requested_by=$2
      RETURNING ${RETURNING}`,
    [idempotencyKey, principal.userId],
  );
  return mapRow(updated.rows[0]);
}

/** Finalize only after both durable commit markers are present. */
export async function recordProvisioningCompleted(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  idempotencyKey: string,
): Promise<ProvisioningLedgerSnapshot> {
  const current = await lockRequest(client, idempotencyKey, principal.userId);
  if (!current.businessCommittedAt || !current.membershipCommittedAt || !current.tenantId) {
    throw new ProvisioningLedgerInvariantError('Provisioning cannot complete before Business and membership commits.');
  }
  if (current.completedAt) return current;
  const updated = await client.query<LedgerRow>(
    `UPDATE public.platform_owner_provisioning_requests
        SET completed_at=now(),state='completed',last_error_code=NULL,updated_at=now()
      WHERE idempotency_key=$1 AND requested_by=$2
      RETURNING ${RETURNING}`,
    [idempotencyKey, principal.userId],
  );
  return mapRow(updated.rows[0]);
}

/** Failure annotations never erase Business/Auth commit evidence. */
export async function recordProvisioningFailure(
  client: Pick<PoolClient, 'query'>,
  principal: AuthorizationPrincipal,
  idempotencyKey: string,
  failure: 'retryable_failure' | 'terminal_failure' | 'reconciliation_required',
  errorCode: string,
): Promise<ProvisioningLedgerSnapshot> {
  const normalizedCode = requireErrorCode(errorCode);
  const current = await lockRequest(client, idempotencyKey, principal.userId);
  if (current.state === 'completed' || current.state === 'terminal_failure') {
    throw new ProvisioningLedgerInvariantError('Completed and terminal provisioning records are immutable.');
  }
  if (current.state === 'membership_committed' && failure === 'terminal_failure') {
    throw new ProvisioningLedgerInvariantError('A committed membership cannot be marked terminal failure.');
  }
  const updated = await client.query<LedgerRow>(
    `UPDATE public.platform_owner_provisioning_requests
        SET state=$3,last_error_code=$4,updated_at=now()
      WHERE idempotency_key=$1 AND requested_by=$2
      RETURNING ${RETURNING}`,
    [idempotencyKey, principal.userId, failure, normalizedCode],
  );
  return mapRow(updated.rows[0]);
}

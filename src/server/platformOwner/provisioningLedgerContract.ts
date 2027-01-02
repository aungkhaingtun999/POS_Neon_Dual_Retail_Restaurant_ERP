import type { ProvisioningState } from './provisioningStateMachine.ts';

export interface ProvisioningLedgerSnapshot {
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly state: ProvisioningState;
  readonly tenantId: string | null;
  readonly businessCommittedAt: string | null;
  readonly membershipCommittedAt: string | null;
  readonly completedAt: string | null;
}

export type ProvisioningResumeDecision =
  | { readonly kind: 'start' }
  | { readonly kind: 'resume_membership'; readonly tenantId: string }
  | { readonly kind: 'finalize'; readonly tenantId: string }
  | { readonly kind: 'replay_completed'; readonly tenantId: string }
  | { readonly kind: 'stop_terminal' }
  | { readonly kind: 'reconcile'; readonly reason: string }
  | { readonly kind: 'conflict' };

/**
 * Derive a safe retry decision from a server-read durable ledger snapshot.
 * The caller must read the ledger under a row lock and separately verify the
 * corresponding Business DB and Auth DB records before executing any step.
 * This pure planner never treats a client-supplied state as evidence.
 */
export function decideProvisioningResume(
  existing: ProvisioningLedgerSnapshot | null,
  incomingIdempotencyKey: string,
  incomingPayloadHash: string,
): ProvisioningResumeDecision {
  if (!existing) return { kind: 'start' };

  if (existing.idempotencyKey !== incomingIdempotencyKey
    || !/^[a-f0-9]{64}$/.test(incomingPayloadHash)
    || !/^[a-f0-9]{64}$/.test(existing.payloadHash)) {
    return { kind: 'conflict' };
  }
  if (existing.payloadHash !== incomingPayloadHash) return { kind: 'conflict' };

  const businessCommitted = existing.businessCommittedAt !== null;
  const membershipCommitted = existing.membershipCommittedAt !== null;
  const hasTenantId = typeof existing.tenantId === 'string' && existing.tenantId.length > 0;

  if (membershipCommitted && (!businessCommitted || !hasTenantId)) {
    return { kind: 'reconcile', reason: 'Membership evidence exists without complete Business DB tenant evidence.' };
  }
  if (businessCommitted && !hasTenantId) {
    return { kind: 'reconcile', reason: 'Business commit evidence has no tenant ID.' };
  }

  switch (existing.state) {
    case 'requested':
      return !businessCommitted && !membershipCommitted && !existing.completedAt
        ? { kind: 'start' }
        : { kind: 'reconcile', reason: 'Requested state conflicts with durable commit evidence.' };
    case 'business_committed':
      return businessCommitted && !membershipCommitted && hasTenantId && !existing.completedAt
        ? { kind: 'resume_membership', tenantId: existing.tenantId as string }
        : { kind: 'reconcile', reason: 'Business-committed state conflicts with durable evidence.' };
    case 'membership_committed':
      return businessCommitted && membershipCommitted && hasTenantId && !existing.completedAt
        ? { kind: 'finalize', tenantId: existing.tenantId as string }
        : { kind: 'reconcile', reason: 'Membership-committed state conflicts with durable evidence.' };
    case 'completed':
      return businessCommitted && membershipCommitted && hasTenantId && existing.completedAt
        ? { kind: 'replay_completed', tenantId: existing.tenantId as string }
        : { kind: 'reconcile', reason: 'Completed state is missing one or more durable commit markers.' };
    case 'retryable_failure':
      if (!businessCommitted && !membershipCommitted && !existing.completedAt) return { kind: 'start' };
      if (businessCommitted && !membershipCommitted && hasTenantId && !existing.completedAt) {
        return { kind: 'resume_membership', tenantId: existing.tenantId as string };
      }
      if (businessCommitted && membershipCommitted && hasTenantId && !existing.completedAt) {
        return { kind: 'finalize', tenantId: existing.tenantId as string };
      }
      return { kind: 'reconcile', reason: 'Retryable state has inconsistent durable evidence.' };
    case 'terminal_failure':
      return { kind: 'stop_terminal' };
    case 'reconciliation_required':
      return { kind: 'reconcile', reason: 'Request is explicitly marked for reconciliation.' };
  }
}

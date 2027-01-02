/**
 * Pure, deterministic provisioning state machine.
 *
 * This module deliberately performs no I/O and does not imply that either
 * database has committed. Callers may advance a state only after observing
 * durable evidence from the corresponding database transaction.
 */
export const PROVISIONING_STATES = [
  'requested',
  'business_committed',
  'membership_committed',
  'completed',
  'retryable_failure',
  'terminal_failure',
  'reconciliation_required',
] as const;

export type ProvisioningState = typeof PROVISIONING_STATES[number];

const transitions: Readonly<Record<ProvisioningState, readonly ProvisioningState[]>> = {
  requested: ['business_committed', 'retryable_failure', 'terminal_failure', 'reconciliation_required'],
  business_committed: ['membership_committed', 'retryable_failure', 'terminal_failure', 'reconciliation_required'],
  membership_committed: ['completed', 'retryable_failure', 'reconciliation_required'],
  completed: [],
  retryable_failure: ['requested', 'business_committed', 'membership_committed', 'reconciliation_required', 'terminal_failure'],
  terminal_failure: [],
  reconciliation_required: ['requested', 'business_committed', 'membership_committed', 'completed', 'retryable_failure', 'terminal_failure'],
};

export class ProvisioningTransitionError extends Error {
  constructor(readonly from: ProvisioningState, readonly to: ProvisioningState) {
    super(`Invalid provisioning state transition: ${from} -> ${to}`);
    this.name = 'ProvisioningTransitionError';
  }
}

export function isProvisioningState(value: unknown): value is ProvisioningState {
  return typeof value === 'string'
    && (PROVISIONING_STATES as readonly string[]).includes(value);
}

export function canTransitionProvisioningState(
  from: ProvisioningState,
  to: ProvisioningState,
): boolean {
  return transitions[from].includes(to);
}

export function assertProvisioningTransition(
  from: ProvisioningState,
  to: ProvisioningState,
): void {
  if (!canTransitionProvisioningState(from, to)) {
    throw new ProvisioningTransitionError(from, to);
  }
}

/**
 * A retry resumes from durable evidence, never from a client-provided state.
 * Evidence is intentionally monotonic: membership cannot exist before the
 * business tenant/subscription commit, and completed requires both databases.
 */
export interface ProvisioningEvidence {
  readonly businessCommitted: boolean;
  readonly membershipCommitted: boolean;
}

export function stateFromProvisioningEvidence(
  evidence: ProvisioningEvidence,
): 'requested' | 'business_committed' | 'membership_committed' {
  if (evidence.membershipCommitted && !evidence.businessCommitted) {
    throw new Error('Provisioning evidence is inconsistent: membership exists without business commit.');
  }
  if (evidence.membershipCommitted) return 'membership_committed';
  if (evidence.businessCommitted) return 'business_committed';
  return 'requested';
}

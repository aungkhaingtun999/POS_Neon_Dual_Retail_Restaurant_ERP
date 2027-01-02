import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProvisioningTransition,
  canTransitionProvisioningState,
  isProvisioningState,
  ProvisioningTransitionError,
  stateFromProvisioningEvidence,
} from './provisioningStateMachine.ts';

test('accepts only the documented provisioning states', () => {
  assert.equal(isProvisioningState('requested'), true);
  assert.equal(isProvisioningState('reconciliation_required'), true);
  assert.equal(isProvisioningState('complete'), false);
  assert.equal(isProvisioningState({ state: 'completed' }), false);
});

test('allows forward progress only after the prior durable stage', () => {
  assert.equal(canTransitionProvisioningState('requested', 'business_committed'), true);
  assert.equal(canTransitionProvisioningState('business_committed', 'membership_committed'), true);
  assert.equal(canTransitionProvisioningState('membership_committed', 'completed'), true);
  assert.equal(canTransitionProvisioningState('requested', 'completed'), false);
  assert.equal(canTransitionProvisioningState('business_committed', 'completed'), false);
});

test('completed and terminal failure are immutable', () => {
  assert.equal(canTransitionProvisioningState('completed', 'retryable_failure'), false);
  assert.equal(canTransitionProvisioningState('terminal_failure', 'requested'), false);
});

test('retryable and reconciliation states can resume from verified durable evidence', () => {
  assert.equal(canTransitionProvisioningState('retryable_failure', 'requested'), true);
  assert.equal(canTransitionProvisioningState('retryable_failure', 'business_committed'), true);
  assert.equal(canTransitionProvisioningState('reconciliation_required', 'membership_committed'), true);
  assert.equal(canTransitionProvisioningState('reconciliation_required', 'completed'), true);
});

test('assertion reports invalid transition with exact states', () => {
  assert.throws(
    () => assertProvisioningTransition('requested', 'completed'),
    (error: unknown) => error instanceof ProvisioningTransitionError
      && error.from === 'requested' && error.to === 'completed',
  );
});

test('retry resumes from business evidence without creating a second tenant', () => {
  assert.equal(stateFromProvisioningEvidence({
    businessCommitted: true,
    membershipCommitted: false,
  }), 'business_committed');
});

test('retry resumes from membership evidence and can complete', () => {
  assert.equal(stateFromProvisioningEvidence({
    businessCommitted: true,
    membershipCommitted: true,
  }), 'membership_committed');
});

test('rejects impossible membership-only evidence', () => {
  assert.throws(() => stateFromProvisioningEvidence({
    businessCommitted: false,
    membershipCommitted: true,
  }), /membership exists without business commit/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { decideProvisioningResume, type ProvisioningLedgerSnapshot } from './provisioningLedgerContract.ts';

const key = '8f8d9f10-6c5e-4f12-9d2c-3f5e7a9b1c20';
const hash = 'a'.repeat(64);
const base: ProvisioningLedgerSnapshot = {
  idempotencyKey: key,
  payloadHash: hash,
  state: 'requested',
  tenantId: null,
  businessCommittedAt: null,
  membershipCommittedAt: null,
  completedAt: null,
};

test('starts only when no durable ledger record exists', () => {
  assert.deepEqual(decideProvisioningResume(null, key, hash), { kind: 'start' });
  assert.deepEqual(decideProvisioningResume(base, key, hash), { kind: 'start' });
});

test('rejects idempotency key or canonical payload mismatch', () => {
  assert.deepEqual(decideProvisioningResume(base, 'different-key', hash), { kind: 'conflict' });
  assert.deepEqual(decideProvisioningResume(base, key, 'b'.repeat(64)), { kind: 'conflict' });
  assert.deepEqual(decideProvisioningResume(base, key, 'not-a-hash'), { kind: 'conflict' });
});

test('resumes membership only from durable business commit evidence', () => {
  assert.deepEqual(decideProvisioningResume({
    ...base,
    state: 'business_committed',
    tenantId: 'synthetic-store-001',
    businessCommittedAt: '2027-01-02T10:00:00.000Z',
  }, key, hash), { kind: 'resume_membership', tenantId: 'synthetic-store-001' });
});

test('finalizes only when both durable database commits are evidenced', () => {
  assert.deepEqual(decideProvisioningResume({
    ...base,
    state: 'membership_committed',
    tenantId: 'synthetic-store-001',
    businessCommittedAt: '2027-01-02T10:00:00.000Z',
    membershipCommittedAt: '2027-01-02T10:00:02.000Z',
  }, key, hash), { kind: 'finalize', tenantId: 'synthetic-store-001' });
});

test('replays a completed request without creating another tenant', () => {
  assert.deepEqual(decideProvisioningResume({
    ...base,
    state: 'completed',
    tenantId: 'synthetic-store-001',
    businessCommittedAt: '2027-01-02T10:00:00.000Z',
    membershipCommittedAt: '2027-01-02T10:00:02.000Z',
    completedAt: '2027-01-02T10:00:03.000Z',
  }, key, hash), { kind: 'replay_completed', tenantId: 'synthetic-store-001' });
});

test('never trusts contradictory commit markers or state', () => {
  const impossible = [
    { ...base, state: 'requested' as const, businessCommittedAt: '2027-01-02T10:00:00.000Z', tenantId: 'synthetic-store-001' },
    { ...base, state: 'business_committed' as const, membershipCommittedAt: '2027-01-02T10:00:00.000Z', tenantId: 'synthetic-store-001' },
    { ...base, state: 'completed' as const, businessCommittedAt: '2027-01-02T10:00:00.000Z', membershipCommittedAt: '2027-01-02T10:00:02.000Z', tenantId: 'synthetic-store-001' },
    { ...base, state: 'membership_committed' as const, membershipCommittedAt: '2027-01-02T10:00:00.000Z' },
  ];
  for (const snapshot of impossible) {
    assert.equal(decideProvisioningResume(snapshot, key, hash).kind, 'reconcile');
  }
});

test('terminal failures cannot be retried automatically', () => {
  assert.deepEqual(decideProvisioningResume({ ...base, state: 'terminal_failure' }, key, hash), { kind: 'stop_terminal' });
});

test('retryable failures resume from durable evidence, not the old error label', () => {
  assert.deepEqual(decideProvisioningResume({
    ...base,
    state: 'retryable_failure',
    tenantId: 'synthetic-store-001',
    businessCommittedAt: '2027-01-02T10:00:00.000Z',
  }, key, hash), { kind: 'resume_membership', tenantId: 'synthetic-store-001' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import type { CanonicalProvisioningRequest } from './provisioningRequest.ts';
import {
  createOrLockProvisioningRequest,
  recordBusinessCommit,
  recordMembershipCommit,
  recordProvisioningCompleted,
  recordProvisioningFailure,
  ProvisioningLedgerConflictError,
  ProvisioningLedgerInvariantError,
} from './provisioningLedgerRepository.ts';

const principal: AuthorizationPrincipal = {
  userId: '11111111-1111-4111-8111-111111111111',
  googleSub: 'synthetic-owner',
  email: 'owner@example.invalid',
  isPlatformOwner: true,
  sessionTokenHash: 'synthetic-session',
};
const request: CanonicalProvisioningRequest = {
  idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  businessName: 'Synthetic Shop',
  tenantOwnerEmail: 'tenant-owner@example.invalid',
  businessType: 'retail',
  tier: 'basic',
  cycle: 'monthly',
  unitPriceMinor: 25000,
  currency: 'MMK',
  region: 'MM-YGN',
};
const hash = 'a'.repeat(64);
const tenantId = 'synthetic-tenant-001';

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'synthetic-ledger-id',
    idempotency_key: request.idempotencyKey,
    payload_hash: hash,
    requested_by: principal.userId,
    state: 'requested',
    tenant_id: null,
    business_committed_at: null,
    membership_committed_at: null,
    completed_at: null,
    last_error_code: null,
    ...overrides,
  };
}

function fakeClient(responses: Array<{ rowCount: number | null; rows: unknown[] }>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      const response = responses.shift();
      if (!response) throw new Error('Unexpected SQL call in fake client.');
      return response;
    },
  };
  return { client: client as unknown as Pick<PoolClient, 'query'>, calls };
}

test('creates a new request using only server-derived owner and payload digest', async () => {
  const fake = fakeClient([{ rowCount: 1, rows: [row()] }]);
  const result = await createOrLockProvisioningRequest(fake.client, principal, request, hash);
  assert.equal(result.state, 'requested');
  assert.deepEqual(fake.calls[0].values, [request.idempotencyKey, hash, principal.userId]);
  assert.match(fake.calls[0].sql, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
});

test('locks an existing request and permits only same owner and same payload retry', async () => {
  const fake = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [row({ state: 'business_committed', tenant_id: tenantId, business_committed_at: new Date() })] },
  ]);
  const result = await createOrLockProvisioningRequest(fake.client, principal, request, hash);
  assert.equal(result.state, 'business_committed');
  assert.match(fake.calls[1].sql, /FOR UPDATE/);
});

test('does not disclose a request owned by another App Owner', async () => {
  const fake = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [row({ requested_by: '33333333-3333-4333-8333-333333333333' })] },
  ]);
  await assert.rejects(
    createOrLockProvisioningRequest(fake.client, principal, request, hash),
    ProvisioningLedgerConflictError,
  );
});

test('rejects idempotency reuse with a different canonical payload hash', async () => {
  const fake = fakeClient([
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [row({ payload_hash: 'b'.repeat(64) })] },
  ]);
  await assert.rejects(
    createOrLockProvisioningRequest(fake.client, principal, request, hash),
    /different provisioning payload/,
  );
});

test('records Business commit evidence only after locking the request', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [row()] },
    { rowCount: 1, rows: [row({ state: 'business_committed', tenant_id: tenantId, business_committed_at: new Date() })] },
  ]);
  const result = await recordBusinessCommit(fake.client, principal, request.idempotencyKey, tenantId);
  assert.equal(result.state, 'business_committed');
  assert.equal(result.tenantId, tenantId);
  assert.match(fake.calls[0].sql, /FOR UPDATE/);
  assert.match(fake.calls[1].sql, /business_committed_at=COALESCE/);
});

test('does not allow a different tenant to replace committed Business evidence', async () => {
  const fake = fakeClient([{ rowCount: 1, rows: [row({
    state: 'business_committed', tenant_id: 'synthetic-other-tenant', business_committed_at: new Date(),
  })] }]);
  await assert.rejects(
    recordBusinessCommit(fake.client, principal, request.idempotencyKey, tenantId),
    ProvisioningLedgerConflictError,
  );
});

test('requires matching Business commit evidence before membership evidence', async () => {
  const fake = fakeClient([{ rowCount: 1, rows: [row()] }]);
  await assert.rejects(
    recordMembershipCommit(fake.client, principal, request.idempotencyKey, tenantId),
    ProvisioningLedgerInvariantError,
  );
  assert.equal(fake.calls.length, 1);
});

test('records membership marker with one row-locked Auth transaction update', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [row({ state: 'business_committed', tenant_id: tenantId, business_committed_at: new Date() })] },
    { rowCount: 1, rows: [row({
      state: 'membership_committed', tenant_id: tenantId,
      business_committed_at: new Date(), membership_committed_at: new Date(),
    })] },
  ]);
  const result = await recordMembershipCommit(fake.client, principal, request.idempotencyKey, tenantId);
  assert.equal(result.state, 'membership_committed');
  assert.match(fake.calls[0].sql, /FOR UPDATE/);
  assert.match(fake.calls[1].sql, /membership_committed_at=now\(\)/);
});

test('completion requires both durable commit markers', async () => {
  const fake = fakeClient([{ rowCount: 1, rows: [row({
    state: 'business_committed', tenant_id: tenantId, business_committed_at: new Date(),
  })] }]);
  await assert.rejects(
    recordProvisioningCompleted(fake.client, principal, request.idempotencyKey),
    /cannot complete before Business and membership commits/,
  );
});

test('completes only a fully committed request', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [row({
      state: 'membership_committed', tenant_id: tenantId,
      business_committed_at: new Date(), membership_committed_at: new Date(),
    })] },
    { rowCount: 1, rows: [row({
      state: 'completed', tenant_id: tenantId,
      business_committed_at: new Date(), membership_committed_at: new Date(), completed_at: new Date(),
    })] },
  ]);
  const result = await recordProvisioningCompleted(fake.client, principal, request.idempotencyKey);
  assert.equal(result.state, 'completed');
  assert.match(fake.calls[1].sql, /completed_at=now\(\)/);
});

test('failure annotations preserve durable commit evidence and validate error codes', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [row({
      state: 'business_committed', tenant_id: tenantId, business_committed_at: new Date(),
    })] },
    { rowCount: 1, rows: [row({
      state: 'retryable_failure', tenant_id: tenantId,
      business_committed_at: new Date(), last_error_code: 'auth_unavailable',
    })] },
  ]);
  const result = await recordProvisioningFailure(
    fake.client, principal, request.idempotencyKey, 'retryable_failure', 'auth_unavailable',
  );
  assert.equal(result.tenantId, tenantId);
  assert.ok(result.businessCommittedAt);
  assert.equal(result.lastErrorCode, 'auth_unavailable');
  await assert.rejects(
    recordProvisioningFailure(fake.client, principal, request.idempotencyKey, 'retryable_failure', 'Bad Code'),
    ProvisioningLedgerInvariantError,
  );
});

test('completed and terminal records cannot be rewritten as failures', async () => {
  const fake = fakeClient([{ rowCount: 1, rows: [row({ state: 'completed', completed_at: new Date() })] }]);
  await assert.rejects(
    recordProvisioningFailure(fake.client, principal, request.idempotencyKey, 'retryable_failure', 'temporary_error'),
    /immutable/,
  );
});

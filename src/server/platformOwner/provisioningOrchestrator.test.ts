import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import {
  provisionTenantWithOwnerMembership,
  type AuthTransactionRunner,
} from './provisioningOrchestrator.ts';

const principal: AuthorizationPrincipal = {
  userId: '11111111-1111-4111-8111-111111111111',
  googleSub: 'synthetic-owner',
  email: 'owner@example.invalid',
  isPlatformOwner: true,
  sessionTokenHash: 'synthetic-session',
};
const tenantId = 'synthetic-tenant-001';
const ownerId = '22222222-2222-4222-8222-222222222222';
const request = {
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

function fakeEnvironment(options: { existingTenantId?: string | null; membershipExists?: boolean; state?: string; ownerChanges?: boolean; failCommitTransaction?: number } = {}) {
  let ledger = {
    id: 'synthetic-ledger-id',
    idempotency_key: request.idempotencyKey,
    payload_hash: '',
    requested_by: principal.userId,
    state: options.state ?? (options.existingTenantId ? 'business_committed' : 'requested'),
    tenant_id: options.existingTenantId ?? null,
    business_committed_at: options.existingTenantId ? new Date() : null,
    membership_committed_at: null as Date | null,
    completed_at: null as Date | null,
    last_error_code: null as string | null,
  };
  const calls: string[] = [];
  let membershipExists = options.membershipExists ?? false;
  let ownerLookupCount = 0;
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push(sql);
      if (sql.includes('set_config')) return { rowCount: 1, rows: [{ set_config: principal.userId }] };
      if (sql.includes('FROM public.app_users')) {
        ownerLookupCount += 1;
        const resolvedId = options.ownerChanges && ownerLookupCount > 1
          ? '33333333-3333-4333-8333-333333333333'
          : ownerId;
        return { rowCount: 1, rows: [{ id: resolvedId, email: request.tenantOwnerEmail }] };
      }
      if (sql.includes('INSERT INTO public.platform_owner_provisioning_requests')) {
        ledger.payload_hash = String(values?.[1] ?? '');
        return { rowCount: 1, rows: [{ ...ledger }] };
      }
      if (sql.includes('FROM public.platform_owner_provisioning_requests')) {
        return { rowCount: 1, rows: [{ ...ledger }] };
      }
      if (sql.includes('UPDATE public.platform_owner_provisioning_requests')) {
        if (sql.includes('tenant_id=$3')) {
          ledger = { ...ledger, tenant_id: String(values?.[2]), business_committed_at: new Date(), state: 'business_committed', last_error_code: null };
        } else if (sql.includes('membership_committed_at=now()')) {
          ledger = { ...ledger, membership_committed_at: new Date(), state: 'membership_committed', last_error_code: null };
        } else if (sql.includes('completed_at=now()')) {
          ledger = { ...ledger, completed_at: new Date(), state: 'completed', last_error_code: null };
        } else if (sql.includes('SET state=$3,last_error_code=$4')) {
          ledger = { ...ledger, state: String(values?.[2]), last_error_code: String(values?.[3]) };
        }
        return { rowCount: 1, rows: [{ ...ledger }] };
      }
      if (sql.includes('INSERT INTO public.tenant_memberships')) {
        if (membershipExists) return { rowCount: 0, rows: [] };
        membershipExists = true;
        return { rowCount: 1, rows: [{ id: 'synthetic-membership-id' }] };
      }
      if (sql.includes('FROM public.tenant_memberships')) {
        return membershipExists
          ? { rowCount: 1, rows: [{ id: 'synthetic-membership-id' }] }
          : { rowCount: 0, rows: [] };
      }
      throw new Error(`Unexpected SQL in fake environment: ${sql}`);
    },
  };
  let transactionCount = 0;
  let injectedCommitFailureUsed = false;
  const runAuthTransaction: AuthTransactionRunner = async (_principal, work) => {
    transactionCount += 1;
    const ledgerBefore = { ...ledger };
    const membershipBefore = membershipExists;
    const result = await work(client as unknown as Pick<PoolClient, 'query'>);
    if (!injectedCommitFailureUsed && options.failCommitTransaction === transactionCount) {
      injectedCommitFailureUsed = true;
      ledger = ledgerBefore;
      membershipExists = membershipBefore;
      throw new Error('synthetic Auth transaction commit failure');
    }
    return result;
  };
  return { runAuthTransaction, calls, get transactionCount() { return transactionCount; }, get ledger() { return ledger; } };
}

test('runs provisioning as separately authorized phases and atomically records membership evidence', async () => {
  const fake = fakeEnvironment();
  let businessCalls = 0;
  const result = await provisionTenantWithOwnerMembership(
    principal,
    request,
    async (canonical, approvedOwner, existingTenantId) => {
      businessCalls += 1;
      assert.equal(canonical.idempotencyKey, request.idempotencyKey);
      assert.equal(approvedOwner.userId, ownerId);
      assert.equal(approvedOwner.email, request.tenantOwnerEmail);
      assert.equal(existingTenantId, null);
      return { tenantId, tenantOwnerUserId: approvedOwner.userId };
    },
    fake.runAuthTransaction,
  );
  assert.equal(businessCalls, 1);
  assert.equal(fake.transactionCount, 4);
  assert.equal(result.tenantId, tenantId);
  assert.equal(result.tenantOwnerUserId, ownerId);
  assert.equal(result.membershipId, 'synthetic-membership-id');
  assert.equal(result.created, true);
  assert.equal(result.ledger.state, 'completed');
  assert.ok(fake.ledger.business_committed_at);
  assert.ok(fake.ledger.membership_committed_at);
  assert.ok(fake.ledger.completed_at);
  const membershipInsert = fake.calls.findIndex(sql => sql.includes('INSERT INTO public.tenant_memberships'));
  const membershipMarker = fake.calls.findIndex(sql => sql.includes('membership_committed_at=now()'));
  assert.ok(membershipInsert >= 0 && membershipMarker > membershipInsert);
});

test('does not start membership phase if Business ensure fails', async () => {
  const fake = fakeEnvironment();
  await assert.rejects(
    provisionTenantWithOwnerMembership(
      principal,
      request,
      async () => { throw new Error('synthetic business failure'); },
      fake.runAuthTransaction,
    ),
    /synthetic business failure/,
  );
  assert.equal(fake.transactionCount, 2);
  assert.equal(fake.calls.some(sql => sql.includes('INSERT INTO public.tenant_memberships')), false);
  assert.equal(fake.ledger.state, 'retryable_failure');
  assert.equal(fake.ledger.last_error_code, 'business_provisioning_failed');
});

test('retries an existing Business tenant without creating a second tenant', async () => {
  const fake = fakeEnvironment({ existingTenantId: tenantId, membershipExists: true });
  let receivedExistingTenantId: string | null = null;
  const result = await provisionTenantWithOwnerMembership(
    principal,
    request,
    async (_canonical, approvedOwner, existingTenantId) => {
      receivedExistingTenantId = existingTenantId;
      assert.equal(approvedOwner.userId, ownerId);
      return { tenantId, tenantOwnerUserId: approvedOwner.userId };
    },
    fake.runAuthTransaction,
  );
  assert.equal(receivedExistingTenantId, tenantId);
  assert.equal(result.created, false);
  assert.equal(result.ledger.state, 'completed');
  assert.equal(fake.transactionCount, 4);
});


test('recovers the same Business tenant when Auth evidence commit fails after Business commit', async () => {
  const fake = fakeEnvironment({ failCommitTransaction: 2 });
  let businessCalls = 0;
  const ensureBusiness = async (_canonical: typeof request, approvedOwner: { userId: string }, existingTenantId: string | null) => {
    businessCalls += 1;
    // The business writer's durable subscription idempotency key recovers the
    // same tenant even when the Auth ledger still has no business evidence.
    assert.equal(existingTenantId, null);
    return { tenantId, tenantOwnerUserId: approvedOwner.userId };
  };

  await assert.rejects(
    provisionTenantWithOwnerMembership(principal, request, ensureBusiness, fake.runAuthTransaction),
    /synthetic Auth transaction commit failure/,
  );
  assert.equal(fake.ledger.state, 'retryable_failure');
  assert.equal(fake.ledger.last_error_code, 'business_evidence_write_failed');
  assert.equal(fake.ledger.tenant_id, null);
  assert.equal(businessCalls, 1);
  assert.equal(fake.calls.some(sql => sql.includes('INSERT INTO public.tenant_memberships')), false);

  const result = await provisionTenantWithOwnerMembership(
    principal,
    request,
    ensureBusiness,
    fake.runAuthTransaction,
  );
  assert.equal(businessCalls, 2);
  assert.equal(result.tenantId, tenantId);
  assert.equal(result.ledger.state, 'completed');
  assert.equal(fake.ledger.tenant_id, tenantId);
});


test('rolls back membership and ledger evidence together when the membership transaction commit fails', async () => {
  const fake = fakeEnvironment({ failCommitTransaction: 3 });
  let businessCalls = 0;
  const ensureBusiness = async (_canonical: typeof request, approvedOwner: { userId: string }, existingTenantId: string | null) => {
    businessCalls += 1;
    if (businessCalls === 1) assert.equal(existingTenantId, null);
    else assert.equal(existingTenantId, tenantId);
    return { tenantId, tenantOwnerUserId: approvedOwner.userId };
  };

  await assert.rejects(
    provisionTenantWithOwnerMembership(principal, request, ensureBusiness, fake.runAuthTransaction),
    /synthetic Auth transaction commit failure/,
  );
  assert.equal(fake.ledger.state, 'retryable_failure');
  assert.equal(fake.ledger.last_error_code, 'membership_provisioning_failed');
  assert.ok(fake.ledger.business_committed_at);
  assert.equal(fake.ledger.membership_committed_at, null);
  assert.equal(fake.calls.some(sql => sql.includes('INSERT INTO public.tenant_memberships')), true);

  const result = await provisionTenantWithOwnerMembership(
    principal,
    request,
    ensureBusiness,
    fake.runAuthTransaction,
  );
  assert.equal(result.ledger.state, 'completed');
  assert.equal(result.membershipId, 'synthetic-membership-id');
  assert.equal(result.created, true);
  assert.equal(businessCalls, 2);
  assert.ok(fake.ledger.membership_committed_at);
});

test('replays an existing membership after completion-ledger commit failure without duplicating it', async () => {
  const fake = fakeEnvironment({ failCommitTransaction: 4 });
  let businessCalls = 0;
  const ensureBusiness = async (_canonical: typeof request, approvedOwner: { userId: string }, existingTenantId: string | null) => {
    businessCalls += 1;
    return { tenantId, tenantOwnerUserId: approvedOwner.userId };
  };

  await assert.rejects(
    provisionTenantWithOwnerMembership(principal, request, ensureBusiness, fake.runAuthTransaction),
    /synthetic Auth transaction commit failure/,
  );
  assert.equal(fake.ledger.state, 'retryable_failure');
  assert.equal(fake.ledger.last_error_code, 'completion_record_failed');
  assert.ok(fake.ledger.membership_committed_at);
  assert.equal(fake.ledger.completed_at, null);

  const result = await provisionTenantWithOwnerMembership(
    principal,
    request,
    ensureBusiness,
    fake.runAuthTransaction,
  );
  assert.equal(result.ledger.state, 'completed');
  assert.equal(result.created, false);
  assert.equal(result.membershipId, 'synthetic-membership-id');
  assert.equal(businessCalls, 2);
  assert.equal(fake.ledger.completed_at !== null, true);
});

test('terminal failure blocks before invoking the Business callback', async () => {
  const fake = fakeEnvironment({ state: 'terminal_failure' });
  let businessCalled = false;
  await assert.rejects(
    provisionTenantWithOwnerMembership(
      principal,
      request,
      async (_canonical, approvedOwner) => {
        businessCalled = true;
        return { tenantId, tenantOwnerUserId: approvedOwner.userId };
      },
      fake.runAuthTransaction,
    ),
    /terminal and cannot be resumed/,
  );
  assert.equal(businessCalled, false);
  assert.equal(fake.transactionCount, 1);
});

test('rejects owner identity changes before writing membership', async () => {
  const fake = fakeEnvironment({ ownerChanges: true });
  let businessCommitted = false;
  await assert.rejects(
    provisionTenantWithOwnerMembership(
      principal,
      request,
      async (_canonical, approvedOwner) => {
        businessCommitted = true;
        return { tenantId, tenantOwnerUserId: approvedOwner.userId };
      },
      fake.runAuthTransaction,
    ),
    /identity changed during provisioning/,
  );
  assert.equal(businessCommitted, true);
  assert.equal(fake.calls.some(sql => sql.includes('INSERT INTO public.tenant_memberships')), false);
  assert.equal(fake.transactionCount, 3);
});


test('annotates membership identity conflicts as reconciliation-required without losing Business evidence', async () => {
  const fake = fakeEnvironment({ ownerChanges: true });
  await assert.rejects(
    provisionTenantWithOwnerMembership(
      principal,
      request,
      async (_canonical, approvedOwner) => ({ tenantId, tenantOwnerUserId: approvedOwner.userId }),
      fake.runAuthTransaction,
    ),
    /identity changed during provisioning/,
  );
  assert.equal(fake.ledger.state, 'reconciliation_required');
  assert.equal(fake.ledger.tenant_id, tenantId);
  assert.ok(fake.ledger.business_committed_at);
  assert.equal(fake.ledger.membership_committed_at, null);
  assert.equal(fake.ledger.last_error_code, 'identity_or_membership_conflict');
});

test('preserves the original Business error when App Owner authorization prevents failure annotation', async () => {
  const fake = fakeEnvironment();
  let calls = 0;
  const revokedRunner: AuthTransactionRunner = async (p, work) => {
    calls += 1;
    if (calls > 1) throw new Error('synthetic authorization revoked');
    return fake.runAuthTransaction(p, work);
  };
  await assert.rejects(
    provisionTenantWithOwnerMembership(
      principal,
      request,
      async () => { throw new Error('synthetic Business unavailable'); },
      revokedRunner,
    ),
    /synthetic Business unavailable/,
  );
  assert.equal(fake.ledger.state, 'requested');
  assert.equal(fake.transactionCount, 1);
});

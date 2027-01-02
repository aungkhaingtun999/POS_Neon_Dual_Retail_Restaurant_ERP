import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from '../auth/authorizationPrincipal.ts';
import {
  provisionOwnerMembershipAfterBusinessCommit,
} from './ownerMembershipWriter.ts';

const principal: AuthorizationPrincipal = {
  userId: '11111111-1111-4111-8111-111111111111',
  googleSub: 'synthetic-app-owner-sub',
  email: 'app-owner@example.invalid',
  isPlatformOwner: true,
  sessionTokenHash: 'synthetic-session-hash',
};
const tenantId = 'synthetic-tenant-001';
const targetOwnerId = '22222222-2222-4222-8222-222222222222';

function fakeAuthClient(options: {
  insertRows?: number;
  existingRows?: number;
} = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      if (sql === 'ROLLBACK') return { rowCount: null, rows: [] };
      if (sql.includes('FROM public.auth_sessions')) {
        return { rowCount: 1, rows: [{ session_id: 'synthetic-session' }] };
      }
      if (sql.includes('FROM public.platform_owner_authorizations')) {
        return { rowCount: 1, rows: [{ id: 'synthetic-owner-auth' }] };
      }
      if (sql.includes('INSERT INTO public.tenant_memberships')) {
        return options.insertRows === 0
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [{ id: 'synthetic-membership-id' }] };
      }
      if (sql.includes('FROM public.tenant_memberships')) {
        return options.existingRows === 0
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [{ id: 'synthetic-membership-id' }] };
      }
      return { rowCount: null, rows: [] };
    },
    release() {},
  };
  return {
    client: client as unknown as Pick<PoolClient, 'query' | 'release'>,
    calls,
  };
}

test('commits Business tenant before inserting approved active owner membership', async () => {
  const fake = fakeAuthClient();
  const order: string[] = [];
  const result = await provisionOwnerMembershipAfterBusinessCommit(
    principal,
    fake.client,
    tenantId,
    async () => {
      order.push('business-commit');
      return { tenantId, tenantOwnerUserId: targetOwnerId };
    },
  );
  order.push('auth-membership-insert');
  assert.deepEqual(order, ['business-commit', 'auth-membership-insert']);
  assert.deepEqual(result, {
    membershipId: 'synthetic-membership-id',
    tenantId,
    tenantOwnerUserId: targetOwnerId,
    created: true,
  });
  const setContext = fake.calls.find((call) => call.sql.includes('set_config'));
  assert.deepEqual(setContext?.values, [principal.userId]);
  const insert = fake.calls.find((call) => call.sql.includes('INSERT INTO public.tenant_memberships'));
  assert.deepEqual(insert?.values, [tenantId, targetOwnerId, principal.userId]);
  assert.match(insert?.sql ?? '', /'owner','active'/);
  assert.equal(fake.calls.at(-1)?.sql, 'ROLLBACK');
});

test('does not write membership when the Business commit callback fails', async () => {
  const fake = fakeAuthClient();
  await assert.rejects(
    provisionOwnerMembershipAfterBusinessCommit(principal, fake.client, tenantId, async () => {
      throw new Error('synthetic Business transaction failure');
    }),
    /synthetic Business transaction failure/,
  );
  assert.equal(fake.calls.some((call) => call.sql.includes('INSERT INTO public.tenant_memberships')), false);
});

test('rejects a mismatched tenant ID before Auth membership insert', async () => {
  const fake = fakeAuthClient();
  await assert.rejects(
    provisionOwnerMembershipAfterBusinessCommit(principal, fake.client, tenantId, async () => ({
      tenantId: 'different-tenant',
      tenantOwnerUserId: targetOwnerId,
    })),
    /does not match the requested tenant/,
  );
  assert.equal(fake.calls.some((call) => call.sql.includes('INSERT INTO public.tenant_memberships')), false);
});

test('replays only the exact active owner membership approved by this App Owner', async () => {
  const fake = fakeAuthClient({ insertRows: 0, existingRows: 1 });
  const result = await provisionOwnerMembershipAfterBusinessCommit(
    principal,
    fake.client,
    tenantId,
    async () => ({ tenantId, tenantOwnerUserId: targetOwnerId }),
  );
  assert.equal(result.created, false);
  assert.equal(result.membershipId, 'synthetic-membership-id');
  assert.match(fake.calls.find((call) => call.sql.includes('FROM public.tenant_memberships'))?.sql ?? '', /FOR SHARE/);
});

test('requires reconciliation when an idempotency retry finds conflicting membership', async () => {
  const fake = fakeAuthClient({ insertRows: 0, existingRows: 0 });
  await assert.rejects(
    provisionOwnerMembershipAfterBusinessCommit(
      principal,
      fake.client,
      tenantId,
      async () => ({ tenantId, tenantOwnerUserId: targetOwnerId }),
    ),
    /manual reconciliation is required/,
  );
});

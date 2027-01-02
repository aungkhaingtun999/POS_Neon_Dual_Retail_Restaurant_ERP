import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { resolveApprovedTenantOwner } from './tenantOwnerApproval.ts';

function fakeClient(rows: Array<{ id: string; email: string }>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      return { rowCount: rows.length, rows };
    },
  };
  return { client: client as unknown as Pick<PoolClient, 'query'>, calls };
}

test('resolves the canonical user ID from an active verified Auth account', async () => {
  const fake = fakeClient([{
    id: '22222222-2222-4222-8222-222222222222',
    email: 'tenant-owner@example.invalid',
  }]);
  const owner = await resolveApprovedTenantOwner(fake.client, ' Tenant-Owner@Example.Invalid ');
  assert.deepEqual(owner, {
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'tenant-owner@example.invalid',
  });
  assert.deepEqual(fake.calls[0].values, ['tenant-owner@example.invalid', null]);
  assert.match(fake.calls[0].sql, /NOT EXISTS/);
  assert.match(fake.calls[0].sql, /membership\.tenant_id<>\$2/);
  assert.match(fake.calls[0].sql, /email_verified=true/);
  assert.match(fake.calls[0].sql, /status='active'/);
  assert.match(fake.calls[0].sql, /FOR SHARE/);
});

test('rejects an owner email without an active verified Auth identity', async () => {
  const fake = fakeClient([]);
  await assert.rejects(
    resolveApprovedTenantOwner(fake.client, 'not-registered@example.invalid'),
    /active, verified Google account/,
  );
});

test('rejects malformed and ambiguous owner identity input', async () => {
  const fake = fakeClient([
    { id: '22222222-2222-4222-8222-222222222222', email: 'owner@example.invalid' },
    { id: '33333333-3333-4333-8333-333333333333', email: 'owner@example.invalid' },
  ]);
  await assert.rejects(resolveApprovedTenantOwner(fake.client, 'not-an-email'));
  await assert.rejects(
    resolveApprovedTenantOwner(fake.client, 'owner@example.invalid'),
    /ambiguous/,
  );
});

test('permits only the same tenant membership during an idempotent retry', async () => {
  const fake = fakeClient([{
    id: '22222222-2222-4222-8222-222222222222',
    email: 'tenant-owner@example.invalid',
  }]);
  await resolveApprovedTenantOwner(fake.client, 'tenant-owner@example.invalid', 'store_existing');
  assert.deepEqual(fake.calls[0].values, ['tenant-owner@example.invalid', 'store_existing']);
  assert.match(fake.calls[0].sql, /membership\.tenant_id<>\$2/);
});

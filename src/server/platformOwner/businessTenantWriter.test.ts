import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { canonicalizeProvisioningRequest } from './provisioningRequest.ts';
import {
  ensureBusinessTenantWithClient,
  BusinessTenantProvisioningConflictError,
} from './businessTenantWriter.ts';
import type { ApprovedTenantOwner } from '../auth/tenantOwnerApproval.ts';

const request = canonicalizeProvisioningRequest({
  idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  businessName: 'Synthetic Dual Shop',
  tenantOwnerEmail: 'tenant-owner@example.invalid',
  businessType: 'dual',
  tier: 'enterprise',
  cycle: 'monthly',
  unitPriceMinor: 95000,
  currency: 'MMK',
  region: 'MM-YGN',
});
const owner: ApprovedTenantOwner = {
  userId: '22222222-2222-4222-8222-222222222222',
  email: 'tenant-owner@example.invalid',
};
const tenantId = 'store_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function fakeClient(responses: Array<{ rowCount: number | null; rows: unknown[] }>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      const response = responses.shift();
      if (!response) throw new Error(`Unexpected SQL call: ${sql}`);
      return response;
    },
  };
  return { client: client as unknown as Pick<PoolClient, 'query'>, calls };
}

test('creates an independent tenant and subscription in one caller-owned transaction', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [] }, // advisory lock
    { rowCount: 0, rows: [] }, // no subscription replay
    { rowCount: 0, rows: [] }, // no legacy owner tenant
    { rowCount: 1, rows: [{ tenant_id: tenantId }] },
    { rowCount: 1, rows: [{ id: 'synthetic-subscription-id' }] },
  ]);
  const result = await ensureBusinessTenantWithClient(
    fake.client,
    request,
    owner,
    () => tenantId,
  );
  assert.deepEqual(result, { tenantId, tenantOwnerUserId: owner.userId });
  assert.match(fake.calls[0].sql, /pg_advisory_xact_lock/);
  assert.match(fake.calls[1].sql, /subscriptions s/);
  assert.match(fake.calls[3].sql, /INSERT INTO public.tenants/);
  assert.deepEqual(fake.calls[3].values, [
    tenantId, request.businessName, owner.userId, owner.email,
    request.businessType, request.tier, request.currency, request.region,
  ]);
  assert.match(fake.calls[4].sql, /INSERT INTO public.subscriptions/);
  assert.equal(fake.calls[4].values?.[0], tenantId);
  assert.equal(fake.calls[4].values?.[6], `tenant-provision:${request.idempotencyKey}`);
});

test('replays the existing tenant only when all immutable details match', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [{
      tenant_id: tenantId,
      business_name: request.businessName,
      owner_user_id: owner.userId,
      owner_email: owner.email,
      business_type: request.businessType,
      tier: request.tier,
      cycle: request.cycle,
      unit_price_minor: String(request.unitPriceMinor),
      currency: request.currency,
      region: request.region,
    }] },
  ]);
  const result = await ensureBusinessTenantWithClient(fake.client, request, owner, () => {
    throw new Error('ID factory must not run on replay');
  });
  assert.deepEqual(result, { tenantId, tenantOwnerUserId: owner.userId });
  assert.equal(fake.calls.length, 2);
});

test('rejects a replay whose tenant owner or price differs', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [] },
    { rowCount: 1, rows: [{
      tenant_id: tenantId,
      business_name: request.businessName,
      owner_user_id: '33333333-3333-4333-8333-333333333333',
      owner_email: owner.email,
      business_type: request.businessType,
      tier: request.tier,
      cycle: request.cycle,
      unit_price_minor: String(request.unitPriceMinor),
      currency: request.currency,
      region: request.region,
    }] },
  ]);
  await assert.rejects(
    ensureBusinessTenantWithClient(fake.client, request, owner),
    BusinessTenantProvisioningConflictError,
  );
});

test('does not adopt a pre-existing owner tenant under a new idempotency key', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ tenant_id: 'store_existing' }] },
  ]);
  await assert.rejects(
    ensureBusinessTenantWithClient(fake.client, request, owner, () => tenantId),
    /already belongs to a tenant/,
  );
  assert.equal(fake.calls.some(call => call.sql.includes('INSERT INTO public.tenants')), false);
});

test('rejects an unsafe Store ID generated from an external identity', async () => {
  const fake = fakeClient([
    { rowCount: 1, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
  ]);
  await assert.rejects(
    ensureBusinessTenantWithClient(fake.client, request, owner, () => owner.userId),
    /invalid independent Store ID/,
  );
});

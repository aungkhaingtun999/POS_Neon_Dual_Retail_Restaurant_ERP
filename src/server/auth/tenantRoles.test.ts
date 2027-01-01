import test from 'node:test';
import assert from 'node:assert/strict';
import { isTenantRoleAllowed, type TenantRole } from './tenantRoles.ts';

const roles: TenantRole[] = ['owner', 'manager', 'cashier', 'kitchen', 'viewer'];

test('tenant role checks allow only explicitly listed roles', () => {
  for (const role of roles) {
    assert.equal(isTenantRoleAllowed(role, ['owner', 'manager']), role === 'owner' || role === 'manager');
  }
});

test('unknown, missing and malformed roles fail closed', () => {
  assert.equal(isTenantRoleAllowed(undefined, ['owner']), false);
  assert.equal(isTenantRoleAllowed(null, ['owner']), false);
  assert.equal(isTenantRoleAllowed('platform_admin', ['owner']), false);
  assert.equal(isTenantRoleAllowed('OWNER', ['owner']), false);
});

test('cashier and kitchen capabilities remain separate', () => {
  assert.equal(isTenantRoleAllowed('cashier', ['owner', 'manager', 'cashier']), true);
  assert.equal(isTenantRoleAllowed('cashier', ['owner', 'manager', 'kitchen']), false);
  assert.equal(isTenantRoleAllowed('kitchen', ['owner', 'manager', 'kitchen']), true);
  assert.equal(isTenantRoleAllowed('kitchen', ['owner', 'manager', 'cashier']), false);
  assert.equal(isTenantRoleAllowed('viewer', ['owner', 'manager', 'cashier']), false);
});

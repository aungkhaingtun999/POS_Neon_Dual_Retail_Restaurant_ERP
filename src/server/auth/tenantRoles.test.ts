import test from 'node:test';
import assert from 'node:assert/strict';
import { isKnownTenantRole, isTenantRoleAllowed, TENANT_OPERATION_ROLES, type TenantRole } from './tenantRoles.ts';

const roles: TenantRole[] = ['owner', 'manager', 'cashier', 'kitchen', 'viewer'];

test('known tenant role validation rejects unsupported and malformed database values', () => {
  for (const role of roles) assert.equal(isKnownTenantRole(role), true);
  for (const role of ['platform_admin', 'billing_worker', 'OWNER', '', 'unknown']) {
    assert.equal(isKnownTenantRole(role), false);
  }
  assert.equal(isKnownTenantRole(undefined), false);
  assert.equal(isKnownTenantRole(null), false);
});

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

import { TENANT_OPERATION_ROLES } from './tenantRoles.ts';

test('server operation policy centralizes all tenant route role requirements', () => {
  assert.deepEqual(TENANT_OPERATION_ROLES.retailCatalogRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.warehouseRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantMenuRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantTablesRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.kitchenQueueRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantOrderSummaryRead, roles);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantRecipeEstimateRead, roles);

  assert.deepEqual(TENANT_OPERATION_ROLES.retailCheckout, ['owner', 'manager', 'cashier']);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantTableStateUpdate, ['owner', 'manager', 'cashier']);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantOrderCreate, ['owner', 'manager', 'cashier']);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantSettlement, ['owner', 'manager', 'cashier']);
  assert.deepEqual(TENANT_OPERATION_ROLES.kitchenItemTransition, ['owner', 'manager', 'kitchen']);
  assert.deepEqual(TENANT_OPERATION_ROLES.restaurantRecipeSave, ['owner', 'manager']);
});

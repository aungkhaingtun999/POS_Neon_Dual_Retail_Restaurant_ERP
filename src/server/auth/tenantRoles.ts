export const TENANT_ROLES = ['owner', 'manager', 'cashier', 'kitchen', 'viewer'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export function isKnownTenantRole(role: string | null | undefined): role is TenantRole {
  return role !== undefined && role !== null
    && (TENANT_ROLES as readonly string[]).includes(role);
}

export function isTenantRoleAllowed(
  role: string | null | undefined,
  allowedRoles: readonly TenantRole[],
): boolean {
  return isKnownTenantRole(role) && allowedRoles.includes(role);
}

/**
 * Server-owned operation policy. These roles are intended to be passed to the
 * transaction-time authorization boundary; route middleware is only an early
 * rejection layer and is not the final authorization decision.
 */
export const TENANT_OPERATION_ROLES = {
  retailCatalogRead: TENANT_ROLES,
  warehouseRead: TENANT_ROLES,
  retailCheckout: ['owner', 'manager', 'cashier'],
  purchaseOrderRead: TENANT_ROLES,
  purchaseOrderCreate: ['owner', 'manager'],
  purchaseOrderSubmit: ['owner', 'manager'],
  purchaseOrderCheck: ['owner', 'manager'],
  restaurantMenuRead: TENANT_ROLES,
  restaurantTablesRead: TENANT_ROLES,
  restaurantTableStateUpdate: ['owner', 'manager', 'cashier'],
  restaurantOrderCreate: ['owner', 'manager', 'cashier'],
  kitchenQueueRead: TENANT_ROLES,
  kitchenItemTransition: ['owner', 'manager', 'kitchen'],
  restaurantOrderSummaryRead: TENANT_ROLES,
  restaurantSettlement: ['owner', 'manager', 'cashier'],
  restaurantRecipeSave: ['owner', 'manager'],
  restaurantRecipeEstimateRead: TENANT_ROLES,
} as const satisfies Record<string, readonly TenantRole[]>;

export type TenantOperation = keyof typeof TENANT_OPERATION_ROLES;

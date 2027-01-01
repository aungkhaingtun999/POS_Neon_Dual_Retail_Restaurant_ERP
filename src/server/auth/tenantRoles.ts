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

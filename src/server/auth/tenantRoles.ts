export type TenantRole = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'viewer';

export function isTenantRoleAllowed(
  role: string | null | undefined,
  allowedRoles: readonly TenantRole[],
): boolean {
  return role !== undefined && role !== null
    && (['owner', 'manager', 'cashier', 'kitchen', 'viewer'] as const).includes(role as TenantRole)
    && allowedRoles.includes(role as TenantRole);
}

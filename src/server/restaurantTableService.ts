import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { isRestaurantTableStateReplay } from './restaurantTableStateReplay.ts';

export interface RestaurantTable {
  id: string;
  locationId: string | null;
  code: string;
  name: string;
  zone: string;
  seats: number;
  status: 'free' | 'occupied' | 'cleaning' | 'reserved';
  activeOrderId: string | null;
  isActive: boolean;
}

export async function listRestaurantTables(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  options: { locationId?: string; includeInactive?: boolean } = {},
): Promise<RestaurantTable[]> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantTablesRead', async (client) => {
    const result = await client.query(
      `SELECT id, location_id, code, name, zone, seats, status, active_order_id, is_active
         FROM public.restaurant_tables
        WHERE tenant_id = $1
          AND ($2::text IS NULL OR location_id = $2)
          AND ($3::boolean = true OR is_active = true)
        ORDER BY zone, code, id`,
      [verifiedTenantId, options.locationId ?? null, options.includeInactive ?? false],
    );
    return result.rows.map((row) => ({
      id: row.id,
      locationId: row.location_id,
      code: row.code,
      name: row.name,
      zone: row.zone,
      seats: row.seats,
      status: row.status,
      activeOrderId: row.active_order_id,
      isActive: row.is_active,
    }));
  });
}

/**
 * Manual table state changes are limited to free/reserved/cleaning.
 * Occupied is controlled by order creation; freeing an occupied table
 * requires a separate settlement/close-order workflow.
 */
export async function setRestaurantTableState(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  tableId: string,
  nextState: 'free' | 'reserved' | 'cleaning',
): Promise<RestaurantTable> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantTableStateUpdate', async (client) => {
    const found = await client.query(
      'SELECT id, location_id, code, name, zone, seats, status, active_order_id, is_active FROM public.restaurant_tables WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      [verifiedTenantId, tableId],
    );
    const table = found.rows[0];
    if (!table) throw new Error('Restaurant table was not found.');
    if (table.status === 'occupied' || table.active_order_id) {
      throw new Error('An occupied table can only be released by the order settlement workflow.');
    }
    if (isRestaurantTableStateReplay(table.status, nextState)) {
      return {
        id: table.id,
        locationId: table.location_id,
        code: table.code,
        name: table.name,
        zone: table.zone,
        seats: table.seats,
        status: table.status,
        activeOrderId: table.active_order_id,
        isActive: table.is_active,
      };
    }
    await client.query(
      'UPDATE public.restaurant_tables SET status = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2',
      [verifiedTenantId, tableId, nextState],
    );
    return {
      id: table.id,
      locationId: table.location_id,
      code: table.code,
      name: table.name,
      zone: table.zone,
      seats: table.seats,
      status: nextState,
      activeOrderId: table.active_order_id,
      isActive: table.is_active,
    };
  });
}

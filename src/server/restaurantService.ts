import { randomUUID } from 'node:crypto';
import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { validateRestaurantOrderHeader } from './restaurantValidation.ts';
import { roundMoneyHalfUp } from './money.ts';
import { validateStockQuantity } from './quantity.ts';
import { isSameRestaurantOrderRequest } from './restaurantOrderReplay.ts';
import { isKitchenItemStatusReplay } from './restaurantKitchenReplay.ts';

export type RestaurantOrderType = 'dine_in' | 'takeaway' | 'delivery' | 'qr_order';
export type KitchenItemStatus = 'pending' | 'preparing' | 'ready' | 'served' | 'cancelled';

export interface RestaurantOrderInput {
  orderNo: string;
  orderType: RestaurantOrderType;
  source?: 'pos' | 'qr' | 'grabfood' | 'foodpanda' | 'web';
  locationId?: string | null;
  tableId?: string | null;
  guestCount?: number;
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  note?: string | null;
  items: Array<{
    productId: string;
    quantity: number;
    unitPrice: number;
    course?: 'drink' | 'starter' | 'main' | 'dessert';
    station?: string;
    modifiers?: unknown[];
    note?: string | null;
  }>;
}

function amount(value: number): number {
  return roundMoneyHalfUp(value, 'restaurant amount');
}

/** Tenant ID must be derived from a server-verified authenticated principal. */
export async function createRestaurantOrder(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  input: RestaurantOrderInput,
): Promise<{ orderId: string; orderNo: string; total: string; replayed: boolean }> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  if (!input.orderNo?.trim() || !input.items?.length) throw new Error('Order number and items are required.');
  validateRestaurantOrderHeader(input);
  const orderNo = input.orderNo.trim();

  const lines = input.items.map((item) => {
    if (!item.productId) {
      throw new Error('Invalid menu item or quantity.');
    }
    return { ...item, quantity: validateStockQuantity(item.quantity), unitPrice: amount(item.unitPrice) };
  });
  const subtotal = amount(lines.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));

  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantOrderCreate', async (client) => {
    // The schema already enforces UNIQUE (tenant_id, order_no). Serialize the
    // lookup and insert so a retried/concurrent request can return the original
    // order instead of creating a duplicate or failing on the unique constraint.
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [verifiedTenantId, orderNo],
    );
    const existing = await client.query(
      `SELECT id, order_type, source, location_id, table_id, guest_count,
              customer_name, customer_phone, delivery_address, note, subtotal::text
         FROM public.kitchen_orders
        WHERE tenant_id=$1 AND order_no=$2
        FOR UPDATE`,
      [verifiedTenantId, orderNo],
    );
    if (existing.rows[0]) {
      const savedItems = await client.query(
        `SELECT product_id, qty::text, unit_price::text, course, station, modifiers, note
           FROM public.kitchen_order_items
          WHERE tenant_id=$1 AND order_id=$2`,
        [verifiedTenantId, existing.rows[0].id],
      );
      const same = isSameRestaurantOrderRequest(existing.rows[0], savedItems.rows, {
        orderType: input.orderType,
        source: input.source,
        locationId: input.locationId,
        tableId: input.tableId,
        guestCount: input.guestCount,
        customerName: input.customerName,
        customerPhone: input.customerPhone,
        deliveryAddress: input.deliveryAddress,
        note: input.note,
        subtotal,
        lines: lines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
          unitPrice: line.unitPrice.toFixed(2),
          course: line.course ?? 'main',
          station: line.station?.trim() || 'hot',
          modifiers: line.modifiers ?? [],
          note: line.note ?? null,
        })),
      });
      if (!same) throw new Error('Restaurant order number was already used for a different order payload.');
      return {
        orderId: existing.rows[0].id,
        orderNo,
        total: Number(existing.rows[0].subtotal).toFixed(2),
        replayed: true,
      };
    }

    let table: any = null;
    if (input.tableId) {
      const result = await client.query(
        'SELECT id, location_id, status, active_order_id FROM public.restaurant_tables WHERE tenant_id = $1 AND id = $2 AND is_active = true FOR UPDATE',
        [verifiedTenantId, input.tableId],
      );
      table = result.rows[0];
      if (!table) throw new Error('Restaurant table was not found.');
      if (table.status !== 'free' || table.active_order_id) throw new Error('Restaurant table is already occupied or unavailable.');
      if (input.locationId && table.location_id !== input.locationId) throw new Error('Restaurant table does not belong to the selected location.');
      if (!input.locationId && table.location_id) throw new Error('A location must be selected for this restaurant table.');
    }

    const orderId = randomUUID();
    const orderLines: Array<{ id: string; productId: string; name: string; qty: number; unitPrice: number; course: string; station: string; modifiers: string; note: string | null }> = [];
    for (const line of lines) {
      const result = await client.query(
        'SELECT id, name, sale_price, item_type, is_active FROM public.products WHERE tenant_id = $1 AND id = $2 FOR SHARE',
        [verifiedTenantId, line.productId],
      );
      const product = result.rows[0];
      if (!product || !product.is_active || !['menu', 'both'].includes(product.item_type)) {
        throw new Error('Menu item is unavailable.');
      }
      if (amount(Number(product.sale_price)) !== line.unitPrice) throw new Error('Menu price changed. Refresh the order.');
      orderLines.push({
        id: randomUUID(),
        productId: line.productId,
        name: product.name,
        qty: line.quantity,
        unitPrice: line.unitPrice,
        course: line.course ?? 'main',
        station: line.station?.trim() || 'hot',
        modifiers: JSON.stringify(line.modifiers ?? []),
        note: line.note ?? null,
      });
    }

    await client.query(
      'INSERT INTO public.kitchen_orders (id, tenant_id, location_id, table_id, order_no, order_type, source, status, guest_count, customer_name, customer_phone, delivery_address, subtotal, total, note) VALUES ($1,$2,$3,$4,$5,$6,$7,\'pending\',$8,$9,$10,$11,$12,$12,$13)',
      [orderId, verifiedTenantId, input.locationId ?? null, input.tableId ?? null, orderNo, input.orderType, input.source ?? 'pos', input.guestCount ?? 1, input.customerName ?? null, input.customerPhone ?? null, input.deliveryAddress ?? null, subtotal, input.note ?? null],
    );

    for (const line of orderLines) {
      await client.query(
        'INSERT INTO public.kitchen_order_items (id, tenant_id, order_id, product_id, product_name, qty, unit_price, course, station, modifiers, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)',
        [line.id, verifiedTenantId, orderId, line.productId, line.name, line.qty, line.unitPrice, line.course, line.station, line.modifiers, line.note],
      );
    }

    if (table) {
      await client.query(
        'UPDATE public.restaurant_tables SET status = \'occupied\', active_order_id = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2',
        [verifiedTenantId, input.tableId, orderId],
      );
    }

    return { orderId, orderNo, total: subtotal.toFixed(2), replayed: false };
  });
}

const transitions: Record<KitchenItemStatus, KitchenItemStatus[]> = {
  pending: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['served'],
  served: [],
  cancelled: [],
};

/** KDS item transition with row locks and parent-order status aggregation. */
export async function transitionKitchenItem(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  itemId: string,
  nextStatus: KitchenItemStatus,
): Promise<{ itemId: string; status: KitchenItemStatus; orderStatus: string }> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'kitchenItemTransition', async (client) => {
    const locator = await client.query(
      'SELECT order_id FROM public.kitchen_order_items WHERE tenant_id = $1 AND id = $2',
      [verifiedTenantId, itemId],
    );
    if (!locator.rows[0]) throw new Error('Kitchen item was not found.');
    // Serialize all KDS item transitions for the same order before aggregation.
    const parent = await client.query(
      'SELECT id, status, paid_status FROM public.kitchen_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      [verifiedTenantId, locator.rows[0].order_id],
    );
    if (!parent.rows[0]) throw new Error('Restaurant order was not found.');
    const found = await client.query(
      'SELECT id, order_id, status FROM public.kitchen_order_items WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      [verifiedTenantId, itemId],
    );
    const item = found.rows[0];
    if (!item) throw new Error('Kitchen item was not found.');
    const current = item.status as KitchenItemStatus;
    // If a previous request committed but its response was lost, acknowledge
    // the exact same requested state without issuing another write. Check this
    // before the settled-order guard because replay is read-only.
    if (isKitchenItemStatusReplay(current, nextStatus)) {
      return { itemId, status: current, orderStatus: parent.rows[0].status };
    }
    if (parent.rows[0].paid_status === 'paid' || parent.rows[0].paid_status === 'voided') {
      throw new Error('A settled or voided restaurant order cannot be changed in the kitchen queue.');
    }
    if (!transitions[current]?.includes(nextStatus)) {
      throw new Error(`Invalid kitchen transition: ${current} -> ${nextStatus}.`);
    }

    await client.query(
      'UPDATE public.kitchen_order_items SET status = $3 WHERE tenant_id = $1 AND id = $2',
      [verifiedTenantId, itemId, nextStatus],
    );

    const states = await client.query(
      'SELECT status FROM public.kitchen_order_items WHERE tenant_id = $1 AND order_id = $2',
      [verifiedTenantId, item.order_id],
    );
    const values = states.rows.map((row) => row.status as KitchenItemStatus);
    let orderStatus = 'pending';
    if (values.every((value) => value === 'cancelled')) orderStatus = 'cancelled';
    else if (values.every((value) => value === 'served' || value === 'cancelled') && values.some((value) => value === 'served')) orderStatus = 'served';
    else if (values.some((value) => value === 'preparing' || value === 'served')) orderStatus = 'preparing';
    else if (values.some((value) => value === 'ready')) orderStatus = 'ready';

    await client.query(
      'UPDATE public.kitchen_orders SET status = $3, updated_at = now() WHERE tenant_id = $1 AND id = $2',
      [verifiedTenantId, item.order_id, orderStatus],
    );
    return { itemId, status: nextStatus, orderStatus };
  });
}

export async function listKitchenQueue(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  options: { locationId?: string; statuses?: KitchenItemStatus[] } = {},
): Promise<Array<Record<string, unknown>>> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'kitchenQueueRead', async (client) => {
    const result = await client.query(
      `SELECT o.id AS order_id, o.order_no, o.order_type, o.source, o.table_id,
              o.customer_name, o.note AS order_note, o.created_at AS ordered_at,
              i.id AS item_id, i.product_id, i.product_name, i.qty, i.course,
              i.station, i.status, i.modifiers, i.note AS item_note
         FROM public.kitchen_orders o
         JOIN public.kitchen_order_items i ON i.tenant_id = o.tenant_id AND i.order_id = o.id
        WHERE o.tenant_id = $1
          AND ($2::text IS NULL OR o.location_id = $2)
          AND (cardinality($3::text[]) = 0 OR i.status = ANY($3::text[]))
        ORDER BY o.created_at, i.created_at`,
      [verifiedTenantId, options.locationId ?? null, options.statuses ?? ['pending', 'preparing', 'ready']],
    );
    return result.rows;
  });
}

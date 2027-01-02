import { randomUUID } from 'node:crypto';
import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { roundMoneyHalfUp } from './money.ts';
import { consumeRestaurantRecipeIngredientsInTransaction } from './restaurantRecipeService.ts';
import { normalizePaymentMethod } from './paymentValidation.ts';
import { isSameRestaurantSettlementReplay } from './restaurantSettlementReplay.ts';

export interface RestaurantSettlementInput {
  orderId: string;
  warehouseId: string;
  invoiceNo: string;
  payments: Array<{ method: string; amount: number; reference?: string | null }>;
  cashierId?: string | null;
  cashierName?: string | null;
  currency?: string;
}

function money(value: number): number {
  return roundMoneyHalfUp(value, 'settlement amount');
}

/**
 * Atomically settles one restaurant order, consumes recipe ingredients FIFO,
 * records sale/payment rows and releases its table. Tenant identity must be
 * verified by the server authentication layer before this function is called.
 */
export async function settleRestaurantOrder(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  input: RestaurantSettlementInput,
): Promise<{ saleId: string; invoiceNo: string; total: string; replayed: boolean }> {
  if (!verifiedTenantId || !input.orderId || !input.warehouseId || !input.invoiceNo?.trim()) {
    throw new Error('Verified tenant, order, warehouse and invoice are required.');
  }
  if (!input.payments?.length) throw new Error('At least one payment is required.');
  const payments = input.payments.map((payment) => ({
    method: normalizePaymentMethod(payment.method),
    amount: money(payment.amount),
    reference: payment.reference ?? null,
  }));
  if (payments.some((payment) => !payment.method || payment.amount <= 0)) throw new Error('Invalid payment line.');

  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'restaurantSettlement', async (client) => {
    const warehouse = await client.query(
      'SELECT id FROM public.warehouses WHERE tenant_id = $1 AND id = $2 AND is_active = true',
      [verifiedTenantId, input.warehouseId],
    );
    if (!warehouse.rowCount) throw new Error('Active warehouse was not found for this tenant.');

    const orderResult = await client.query(
      'SELECT id, location_id, table_id, order_no, order_type, status, paid_status, total, discount_amount, service_charge, tax_amount FROM public.kitchen_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      [verifiedTenantId, input.orderId],
    );
    const order = orderResult.rows[0];
    if (!order) throw new Error('Restaurant order was not found.');

    const items = await client.query(
      'SELECT id, product_id, product_name, qty, unit_price FROM public.kitchen_order_items WHERE tenant_id = $1 AND order_id = $2 AND status <> \'cancelled\' ORDER BY id FOR UPDATE',
      [verifiedTenantId, order.id],
    );
    if (!items.rows.length) throw new Error('Restaurant order has no billable items.');
    const subtotal = money(items.rows.reduce((sum, item) => sum + Number(item.qty) * Number(item.unit_price), 0));
    const discount = money(Number(order.discount_amount ?? 0));
    const serviceCharge = money(Number(order.service_charge ?? 0));
    const tax = money(Number(order.tax_amount ?? 0));
    const total = money(Math.max(0, subtotal - discount + serviceCharge + tax));

    const idempotencyKey = `restaurant-order:${order.id}`;
    const existing = await client.query(
      'SELECT id, invoice_no, grand_total::text, currency, warehouse_id FROM public.sales WHERE tenant_id = $1 AND idempotency_key = $2 FOR UPDATE',
      [verifiedTenantId, idempotencyKey],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      const savedItems = await client.query(
        'SELECT product_id, qty::text, unit_price::text, discount_amount::text FROM public.sale_items WHERE tenant_id = $1 AND sale_id = $2',
        [verifiedTenantId, row.id],
      );
      const savedPayments = await client.query(
        'SELECT method, amount::text, reference FROM public.sale_payments WHERE tenant_id = $1 AND sale_id = $2',
        [verifiedTenantId, row.id],
      );
      const same = isSameRestaurantSettlementReplay(
        {
          invoiceNo: row.invoice_no,
          warehouseId: row.warehouse_id,
          currency: row.currency,
          total: row.grand_total,
          items: savedItems.rows,
          payments: savedPayments.rows,
        },
        {
          invoiceNo: input.invoiceNo,
          warehouseId: input.warehouseId,
          currency: input.currency ?? 'MMK',
          total,
          items: items.rows.map(item => ({
            product_id: item.product_id,
            qty: item.qty,
            unit_price: item.unit_price,
            discount_amount: '0.00',
          })),
          payments,
        },
      );
      if (!same) throw new Error('Restaurant order was already settled with a different payment payload.');
      return { saleId: row.id, invoiceNo: row.invoice_no, total: row.grand_total, replayed: true };
    }
    if (order.paid_status === 'paid' || order.paid_status === 'voided') throw new Error('Restaurant order is already settled or voided.');
    if (order.status === 'cancelled') throw new Error('Cancelled restaurant order cannot be settled.');

    const paid = money(payments.reduce((sum, payment) => sum + payment.amount, 0));
    if (paid !== total) throw new Error('Payment total must exactly match the current billable order total.');

    // Pre-lock every menu parent and every current recipe ingredient product
    // in one stable global order before any recipe, FIFO batch or balance row.
    // Including menu parents serializes recipe creation/replacement against
    // settlement, so a concurrent recipe save cannot appear after this lock set
    // was collected but before recipe consumption reads the recipe.
    const menuProductIds = items.rows.map(item => item.product_id);
    await client.query(
      `SELECT p.id
         FROM public.products p
        WHERE p.tenant_id = $1
          AND (
            p.id = ANY($2::text[])
            OR p.id IN (
              SELECT ri.ingredient_product_id
                FROM public.recipes r
                JOIN public.recipe_ingredients ri
                  ON ri.tenant_id = r.tenant_id AND ri.recipe_id = r.id
               WHERE r.tenant_id = $1
                 AND r.menu_product_id = ANY($2::text[])
                 AND r.is_active = true
            )
          )
        ORDER BY p.id
        FOR SHARE OF p`,
      [verifiedTenantId, menuProductIds],
    );

    const saleId = randomUUID();
    const itemCosts = new Map<string, number>();
    for (const [index, item] of items.rows.entries()) {
      const consumed = await consumeRestaurantRecipeIngredientsInTransaction(
        client,
        verifiedTenantId,
        item.product_id,
        Number(item.qty),
        input.warehouseId,
        `${order.id}:${item.id}:${index}`,
      );
      itemCosts.set(item.id, consumed.reduce((sum, ingredient) => sum + ingredient.quantity * ingredient.unitCost, 0) / Number(item.qty));
    }

    await client.query(
      'INSERT INTO public.sales (id, tenant_id, location_id, warehouse_id, invoice_no, order_type, status, subtotal, discount_total, tax_total, grand_total, paid_total, currency, idempotency_key, cashier_id, cashier_name) VALUES ($1,$2,$3,$4,$5,$6,\'completed\',$7,$8,$9,$10,$11,$12,$13,$14,$15)',
      [saleId, verifiedTenantId, order.location_id, input.warehouseId, input.invoiceNo, order.order_type, subtotal, discount, tax, total, paid, input.currency ?? 'MMK', idempotencyKey, input.cashierId ?? null, input.cashierName ?? null],
    );

    for (const item of items.rows) {
      const quantity = Number(item.qty);
      const unitPrice = money(Number(item.unit_price));
      await client.query(
        'INSERT INTO public.sale_items (id, tenant_id, sale_id, product_id, product_name, qty, unit_price, unit_cost, discount_amount, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9)',
        [randomUUID(), verifiedTenantId, saleId, item.product_id, item.product_name, quantity, unitPrice, money(itemCosts.get(item.id) ?? 0), money(quantity * unitPrice)],
      );
    }
    for (const payment of payments) {
      await client.query(
        'INSERT INTO public.sale_payments (id, tenant_id, sale_id, method, amount, reference) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), verifiedTenantId, saleId, payment.method, payment.amount, payment.reference],
      );
    }

    await client.query(
      "UPDATE public.kitchen_orders SET paid_status = 'paid', status = CASE WHEN status = 'served' THEN status ELSE 'ready' END, updated_at = now() WHERE tenant_id = $1 AND id = $2",
      [verifiedTenantId, order.id],
    );
    if (order.table_id) {
      await client.query(
        "UPDATE public.restaurant_tables SET status = 'free', active_order_id = NULL, updated_at = now() WHERE tenant_id = $1 AND id = $2 AND active_order_id = $3",
        [verifiedTenantId, order.table_id, order.id],
      );
    }

    return { saleId, invoiceNo: input.invoiceNo, total: total.toFixed(2), replayed: false };
  });
}

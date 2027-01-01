import { randomUUID } from 'node:crypto';
import { withAuthorizedTenantTransaction } from './db.ts';
import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { roundMoneyHalfUp } from './money.ts';
import { validateStockQuantity } from './quantity.ts';
import { normalizePaymentMethod } from './paymentValidation.ts';

export interface RetailCheckoutLine {
  productId: string;
  quantity: number;
  unitPrice: number;
  discountAmount?: number;
}

export interface RetailCheckoutInput {
  invoiceNo: string;
  idempotencyKey: string;
  currency?: string;
  locationId?: string | null;
  warehouseId: string;
  customerId?: string | null;
  cashierId?: string | null;
  cashierName?: string | null;
  lines: RetailCheckoutLine[];
  payments: Array<{ method: string; amount: number; reference?: string | null }>;
}

export interface RetailCheckoutResult {
  saleId: string;
  invoiceNo: string;
  grandTotal: string;
  status: 'completed';
  replayed: boolean;
}

function money(value: number, field: string): number {
  return roundMoneyHalfUp(value, field);
}

/**
 * Completes a retail checkout atomically.
 *
 * tenantId MUST come from a server-verified authenticated principal, never from
 * a request body/header supplied by the browser. The transaction boundary
 * revalidates the exact session, active membership, operation role and current
 * subscription entitlement while holding the per-user coordination lock.
 */
export async function completeRetailCheckout(
  principal: AuthorizationPrincipal,
  verifiedTenantId: string,
  input: RetailCheckoutInput,
): Promise<RetailCheckoutResult> {
  if (!verifiedTenantId) throw new Error('Verified tenant context is required.');
  if (!input.invoiceNo?.trim() || !input.idempotencyKey?.trim()) {
    throw new Error('Invoice number and idempotency key are required.');
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new Error('Checkout requires at least one line item.');
  }
  if (!Array.isArray(input.payments) || input.payments.length === 0) {
    throw new Error('Checkout requires at least one payment.');
  }

  const normalized = input.lines.map((line) => {
    if (!line.productId) {
      throw new Error('Invalid product or quantity.');
    }
    const quantity = validateStockQuantity(line.quantity);
    const unitPrice = money(line.unitPrice, 'unit price');
    const discountAmount = money(line.discountAmount ?? 0, 'discount');
    if (discountAmount > unitPrice * line.quantity) throw new Error('Line discount exceeds line value.');
    return { ...line, quantity, unitPrice, discountAmount };
  });

  const subtotal = normalized.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  const discountTotal = normalized.reduce((sum, line) => sum + line.discountAmount, 0);
  const grandTotal = money(subtotal - discountTotal, 'grand total');
  const payments = input.payments.map((p) => ({
    method: normalizePaymentMethod(p.method),
    amount: money(p.amount, 'payment amount'),
    reference: p.reference ?? null,
  }));
  if (payments.some((p) => !p.method || p.amount <= 0)) throw new Error('Invalid payment line.');
  const paidTotal = money(payments.reduce((sum, p) => sum + p.amount, 0), 'paid total');
  if (paidTotal !== grandTotal) throw new Error('Payment total must equal the checkout total.');

  return withAuthorizedTenantTransaction(principal, verifiedTenantId, 'retailCheckout', async (client) => {
    const warehouse = await client.query(
      'SELECT id FROM public.warehouses WHERE tenant_id = $1 AND id = $2 AND is_active = true',
      [verifiedTenantId, input.warehouseId],
    );
    if (!warehouse.rowCount) throw new Error('Active warehouse was not found for this tenant.');

    // Serialize retries with the same tenant/key, including the first concurrent request.
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [verifiedTenantId, input.idempotencyKey],
    );
    const existing = await client.query(
      `SELECT id, invoice_no, customer_id, location_id, warehouse_id, currency,
              subtotal::text, discount_total::text, grand_total::text
         FROM public.sales
        WHERE tenant_id = $1 AND idempotency_key = $2
        FOR UPDATE`,
      [verifiedTenantId, input.idempotencyKey],
    );
    if (existing.rowCount) {
      const row = existing.rows[0];
      const savedItems = await client.query(
        `SELECT product_id, qty::text, unit_price::text, discount_amount::text
           FROM public.sale_items WHERE tenant_id = $1 AND sale_id = $2
          ORDER BY product_id, qty, unit_price, discount_amount`,
        [verifiedTenantId, row.id],
      );
      const savedPayments = await client.query(
        `SELECT method, amount::text, reference
           FROM public.sale_payments WHERE tenant_id = $1 AND sale_id = $2
          ORDER BY method, amount, reference NULLS FIRST`,
        [verifiedTenantId, row.id],
      );
      const sortItems = (items: Array<{productId:string;quantity:number;unitPrice:number;discountAmount:number}>) =>
        items.map(item => ({ productId:item.productId, quantity:String(item.quantity), unitPrice:money(item.unitPrice,'unit price').toFixed(2), discountAmount:money(item.discountAmount,'discount').toFixed(2) }))
          .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const requestedItems = sortItems(normalized.map(line=>({productId:line.productId,quantity:line.quantity,unitPrice:line.unitPrice,discountAmount:line.discountAmount})));
      const storedItems = savedItems.rows.map(item=>({productId:item.product_id,quantity:String(Number(item.qty)),unitPrice:Number(item.unit_price).toFixed(2),discountAmount:Number(item.discount_amount).toFixed(2)}))
        .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const requestedPayments = payments.map(p=>({method:p.method,amount:p.amount.toFixed(2),reference:p.reference}))
        .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const storedPaymentLines = savedPayments.rows.map(p=>({method:p.method,amount:Number(p.amount).toFixed(2),reference:p.reference}))
        .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const same = row.invoice_no === input.invoiceNo
        && row.customer_id === (input.customerId ?? null)
        && row.location_id === (input.locationId ?? null)
        && row.warehouse_id === input.warehouseId
        && String(row.currency).trim() === (input.currency ?? 'MMK')
        && Number(row.subtotal).toFixed(2) === money(subtotal,'subtotal').toFixed(2)
        && Number(row.discount_total).toFixed(2) === money(discountTotal,'discount total').toFixed(2)
        && Number(row.grand_total).toFixed(2) === grandTotal.toFixed(2)
        && JSON.stringify(requestedItems) === JSON.stringify(storedItems)
        && JSON.stringify(requestedPayments) === JSON.stringify(storedPaymentLines);
      if (!same) throw new Error('Idempotency key was already used for a different checkout payload.');
      return { saleId: row.id, invoiceNo: row.invoice_no, grandTotal: row.grand_total, status: 'completed', replayed: true };
    }

    const saleId = randomUUID();
    const saleItems: Array<{ id: string; productId: string; productName: string; quantity: number; unitPrice: number; unitCost: number; discount: number; lineTotal: number }> = [];

    // Acquire product, batch and balance locks in stable product-id order.
    // The cart order remains unchanged for totals and replay comparison above.
    const stockLockLines = normalized
      .map((line, originalIndex) => ({ line, originalIndex }))
      .sort((a, b) => a.line.productId.localeCompare(b.line.productId) || a.originalIndex - b.originalIndex);
    const stockProductIds = [...new Set(stockLockLines.map(({ line }) => line.productId))].sort();
    // Retail and Restaurant acquire product-row locks before FIFO batch/balance locks.
    // Lock the complete product set first so overlapping multi-item checkouts serialize
    // before either transaction starts taking inventory ledger locks.
    await client.query(
      'SELECT id FROM public.products WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE',
      [verifiedTenantId, stockProductIds],
    );

    for (const [lineIndex, entry] of stockLockLines.entries()) {
      const line = entry.line;
      const productResult = await client.query(
        'SELECT id, name, sale_price, track_stock, is_active FROM public.products WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [verifiedTenantId, line.productId],
      );
      const product = productResult.rows[0];
      if (!product || !product.is_active) throw new Error('Product is unavailable.');
      if (money(Number(product.sale_price), 'stored product price') !== line.unitPrice) {
        throw new Error('Product price changed. Refresh the cart before checkout.');
      }

      let remaining = line.quantity;
      let totalCost = 0;
      if (product.track_stock) {
        const batches = await client.query(
          'SELECT id, remaining_qty, unit_cost FROM public.inventory_batches WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $3 AND remaining_qty > 0 ORDER BY received_at, id FOR UPDATE',
          [verifiedTenantId, line.productId, input.warehouseId],
        );
        // Compare exact PostgreSQL numeric totals while the FIFO batch rows and
        // balance row are locked. This detects drift before either ledger changes.
        const consistency = await client.query(
          `SELECT b.quantity = COALESCE((
             SELECT SUM(ib.remaining_qty)
               FROM public.inventory_batches ib
              WHERE ib.tenant_id = b.tenant_id
                AND ib.product_id = b.product_id
                AND ib.warehouse_id = b.warehouse_id
           ), 0) AS consistent
             FROM public.inventory_balances b
            WHERE b.tenant_id = $1 AND b.product_id = $2 AND b.warehouse_id = $3
            FOR UPDATE`,
          [verifiedTenantId, line.productId, input.warehouseId],
        );
        if (!consistency.rowCount) throw new Error(`Inventory balance is missing for product ${line.productId}.`);
        if (!consistency.rows[0].consistent) {
          throw new Error(`Inventory batch total does not match the balance for product ${line.productId}.`);
        }
        for (const batch of batches.rows) {
          if (remaining <= 0) break;
          const available = Number(batch.remaining_qty);
          const take = Math.min(available, remaining);
          if (take <= 0) continue;
          await client.query(
            'UPDATE public.inventory_batches SET remaining_qty = remaining_qty - $3 WHERE tenant_id = $1 AND id = $2',
            [verifiedTenantId, batch.id, take],
          );
          totalCost += take * Number(batch.unit_cost);
          remaining -= take;
        }
        if (remaining > 0) throw new Error(`Insufficient stock for product ${line.productId}.`);
        const balanceUpdate = await client.query(
          'UPDATE public.inventory_balances SET quantity = quantity - $3, updated_at = now() WHERE tenant_id = $1 AND product_id = $2 AND warehouse_id = $4 AND quantity >= $3',
          [verifiedTenantId, line.productId, line.quantity, input.warehouseId],
        );
        if (balanceUpdate.rowCount !== 1) throw new Error(`Inventory balance is missing or insufficient for product ${line.productId}.`);
        await client.query(
          "INSERT INTO public.stock_movements (id, tenant_id, product_id, product_name, warehouse_id, movement_type, qty_change, unit_cost, ref_no, idempotency_key) VALUES ($1,$2,$3,$4,$5,'sale',$6,$7,$8,$9)",
          [randomUUID(), verifiedTenantId, line.productId, product.name, input.warehouseId, -line.quantity, totalCost / line.quantity, input.invoiceNo, `sale:${input.idempotencyKey}:${lineIndex}:${line.productId}`],
        );
      }

      saleItems.push({
        id: randomUUID(),
        productId: line.productId,
        productName: product.name,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        unitCost: line.quantity ? totalCost / line.quantity : 0,
        discount: line.discountAmount,
        lineTotal: money(line.quantity * line.unitPrice - line.discountAmount, 'line total'),
      });
    }

    await client.query(
      'INSERT INTO public.sales (id, tenant_id, location_id, warehouse_id, invoice_no, customer_id, order_type, status, subtotal, discount_total, grand_total, paid_total, currency, idempotency_key, cashier_id, cashier_name) VALUES ($1,$2,$3,$4,$5,$6,\'retail\',\'completed\',$7,$8,$9,$10,$11,$12,$13,$14)',
      [saleId, verifiedTenantId, input.locationId ?? null, input.warehouseId, input.invoiceNo, input.customerId ?? null, money(subtotal, 'subtotal'), discountTotal, grandTotal, paidTotal, input.currency ?? 'MMK', input.idempotencyKey, input.cashierId ?? null, input.cashierName ?? null],
    );

    for (const line of saleItems) {
      await client.query(
        'INSERT INTO public.sale_items (id, tenant_id, sale_id, product_id, product_name, qty, unit_price, unit_cost, discount_amount, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [line.id, verifiedTenantId, saleId, line.productId, line.productName, line.quantity, line.unitPrice, money(line.unitCost, 'unit cost'), line.discount, line.lineTotal],
      );
    }
    for (const payment of payments) {
      await client.query(
        'INSERT INTO public.sale_payments (id, tenant_id, sale_id, method, amount, reference) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), verifiedTenantId, saleId, payment.method, payment.amount, payment.reference],
      );
    }

    return { saleId, invoiceNo: input.invoiceNo, grandTotal: grandTotal.toFixed(2), status: 'completed', replayed: false };
  });
}

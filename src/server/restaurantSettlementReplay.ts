type SettlementItem = {
  product_id?: string;
  productId?: string;
  qty?: number | string;
  quantity?: number | string;
  unit_price?: number | string;
  unitPrice?: number | string;
  discount_amount?: number | string;
  discountAmount?: number | string;
};

type SettlementPayment = {
  method: string;
  amount: number | string;
  reference?: string | null;
};

export interface RestaurantSettlementReplayInput {
  invoiceNo: string;
  warehouseId: string;
  currency: string;
  total: number | string;
  items: SettlementItem[];
  payments: SettlementPayment[];
}

function quantity(value: number | string | undefined): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : 'invalid';
}

function amount(value: number | string | undefined): string {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed.toFixed(2) : 'invalid';
}

function normalizedItems(items: SettlementItem[]) {
  return items.map((item) => ({
    productId: item.product_id ?? item.productId ?? '',
    quantity: quantity(item.qty ?? item.quantity),
    unitPrice: amount(item.unit_price ?? item.unitPrice),
    discountAmount: amount(item.discount_amount ?? item.discountAmount ?? 0),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function normalizedPayments(payments: SettlementPayment[]) {
  return payments.map((payment) => ({
    method: payment.method,
    amount: amount(payment.amount),
    reference: payment.reference ?? null,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** A settlement retry must match the complete committed sale and payment payload. */
export function isSameRestaurantSettlementReplay(
  saved: RestaurantSettlementReplayInput,
  requested: RestaurantSettlementReplayInput,
): boolean {
  return saved.invoiceNo === requested.invoiceNo
    && saved.warehouseId === requested.warehouseId
    && saved.currency.trim() === requested.currency.trim()
    && amount(saved.total) === amount(requested.total)
    && JSON.stringify(normalizedItems(saved.items)) === JSON.stringify(normalizedItems(requested.items))
    && JSON.stringify(normalizedPayments(saved.payments)) === JSON.stringify(normalizedPayments(requested.payments));
}

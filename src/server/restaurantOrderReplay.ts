export interface RestaurantOrderReplayHeader {
  order_type: string;
  source: string;
  location_id: string | null;
  table_id: string | null;
  guest_count: number;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  note: string | null;
  subtotal: string | number;
}

export interface RestaurantOrderReplayLine {
  product_id: string;
  qty: string | number;
  unit_price: string | number;
  course: string;
  station: string;
  modifiers: unknown;
  note: string | null;
}

export interface NormalizedRestaurantOrderLine {
  productId: string;
  quantity: number;
  unitPrice: string;
  course: string;
  station: string;
  modifiers: unknown;
  note: string | null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function sortedLineSignatures(lines: NormalizedRestaurantOrderLine[]): string[] {
  return lines.map((line) => stableJson({
    productId: line.productId,
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice).toFixed(2),
    course: line.course,
    station: line.station,
    modifiers: line.modifiers ?? [],
    note: line.note ?? null,
  })).sort();
}

export function isSameRestaurantOrderRequest(
  stored: RestaurantOrderReplayHeader,
  storedLines: RestaurantOrderReplayLine[],
  requested: {
    orderType: string;
    source?: string;
    locationId?: string | null;
    tableId?: string | null;
    guestCount?: number;
    customerName?: string | null;
    customerPhone?: string | null;
    deliveryAddress?: string | null;
    note?: string | null;
    subtotal: number;
    lines: NormalizedRestaurantOrderLine[];
  },
): boolean {
  const sameHeader = stored.order_type === requested.orderType
    && stored.source === (requested.source ?? 'pos')
    && stored.location_id === (requested.locationId ?? null)
    && stored.table_id === (requested.tableId ?? null)
    && Number(stored.guest_count) === (requested.guestCount ?? 1)
    && stored.customer_name === (requested.customerName ?? null)
    && stored.customer_phone === (requested.customerPhone ?? null)
    && stored.delivery_address === (requested.deliveryAddress ?? null)
    && stored.note === (requested.note ?? null)
    && Number(stored.subtotal).toFixed(2) === requested.subtotal.toFixed(2);
  if (!sameHeader || storedLines.length !== requested.lines.length) return false;

  const storedNormalized = storedLines.map((line) => ({
    productId: line.product_id,
    quantity: Number(line.qty),
    unitPrice: Number(line.unit_price).toFixed(2),
    course: line.course,
    station: line.station,
    modifiers: line.modifiers ?? [],
    note: line.note ?? null,
  }));
  const requestedSignatures = sortedLineSignatures(requested.lines);
  const storedSignatures = storedNormalized.map((line) => stableJson(line)).sort();
  return requestedSignatures.every((signature, index) => signature === storedSignatures[index]);
}

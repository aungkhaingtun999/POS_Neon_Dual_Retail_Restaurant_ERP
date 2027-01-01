import type { RestaurantOrderInput } from './restaurantService.ts';

const ORDER_TYPES = ['dine_in', 'takeaway', 'delivery', 'qr_order'] as const;
const ORDER_SOURCES = ['pos', 'qr', 'grabfood', 'foodpanda', 'web'] as const;

/** Validate request fields that must be rejected before opening a database transaction. */
export function validateRestaurantOrderHeader(input: RestaurantOrderInput): void {
  if (!ORDER_TYPES.includes(input.orderType)) throw new Error('Unsupported restaurant order type.');
  if (input.source && !ORDER_SOURCES.includes(input.source)) throw new Error('Unsupported restaurant order source.');
  if (!Number.isInteger(input.guestCount ?? 1) || (input.guestCount ?? 1) < 1) {
    throw new Error('Guest count must be a positive whole number.');
  }
  if (input.orderType === 'dine_in' && !input.tableId) throw new Error('Dine-in order requires a table.');
  if (input.orderType !== 'dine_in' && input.tableId) {
    throw new Error('Only dine-in orders may reserve a restaurant table.');
  }
}

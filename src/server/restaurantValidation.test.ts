import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRestaurantOrderHeader } from './restaurantValidation.ts';
import type { RestaurantOrderInput } from './restaurantService.ts';

function input(overrides: Partial<RestaurantOrderInput> = {}): RestaurantOrderInput {
  return {
    orderNo: 'TEST-ORDER-001',
    orderType: 'dine_in',
    tableId: 'test-table-1',
    guestCount: 2,
    items: [{ productId: 'test-menu-1', quantity: 1, unitPrice: 1000 }],
    ...overrides,
  };
}

test('accepts supported dine-in order with a table', () => {
  assert.doesNotThrow(() => validateRestaurantOrderHeader(input()));
});

test('rejects unsupported order types and sources', () => {
  assert.throws(() => validateRestaurantOrderHeader(input({ orderType: 'unknown' as RestaurantOrderInput['orderType'] })), /Unsupported restaurant order type/);
  assert.throws(() => validateRestaurantOrderHeader(input({ source: 'unknown' as RestaurantOrderInput['source'] })), /Unsupported restaurant order source/);
});

test('requires a table only for dine-in orders', () => {
  assert.throws(() => validateRestaurantOrderHeader(input({ tableId: null })), /Dine-in order requires a table/);
  assert.throws(() => validateRestaurantOrderHeader(input({ orderType: 'takeaway', tableId: 'test-table-1' })), /Only dine-in orders/);
  assert.doesNotThrow(() => validateRestaurantOrderHeader(input({ orderType: 'takeaway', tableId: null })));
});

test('rejects zero, negative and fractional guest counts', () => {
  for (const guestCount of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => validateRestaurantOrderHeader(input({ guestCount })), /Guest count must be a positive whole number/);
  }
});

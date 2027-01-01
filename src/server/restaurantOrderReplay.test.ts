import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameRestaurantOrderRequest } from './restaurantOrderReplay.ts';

const header = {
  order_type: 'dine_in',
  source: 'pos',
  location_id: 'loc-a',
  table_id: 'table-a',
  guest_count: 2,
  customer_name: 'Synthetic Guest',
  customer_phone: null,
  delivery_address: null,
  note: 'No peanuts',
  subtotal: '18500.00',
};

const storedLines = [
  {
    product_id: 'menu-tea',
    qty: '2.000',
    unit_price: '2500.00',
    course: 'drink',
    station: 'bar',
    modifiers: [{ size: 'large', sugar: 'less' }],
    note: null,
  },
  {
    product_id: 'menu-noodle',
    qty: '1.000',
    unit_price: '13500.00',
    course: 'main',
    station: 'hot',
    modifiers: [],
    note: 'Spicy',
  },
];

const requested = {
  orderType: 'dine_in',
  source: 'pos',
  locationId: 'loc-a',
  tableId: 'table-a',
  guestCount: 2,
  customerName: 'Synthetic Guest',
  customerPhone: null,
  deliveryAddress: null,
  note: 'No peanuts',
  subtotal: 18500,
  lines: [
    {
      productId: 'menu-noodle',
      quantity: 1,
      unitPrice: '13500.00',
      course: 'main',
      station: 'hot',
      modifiers: [],
      note: 'Spicy',
    },
    {
      productId: 'menu-tea',
      quantity: 2,
      unitPrice: '2500.00',
      course: 'drink',
      station: 'bar',
      modifiers: [{ sugar: 'less', size: 'large' }],
      note: null,
    },
  ],
};

test('restaurant order replay accepts identical payload regardless of line order or object key order', () => {
  assert.equal(isSameRestaurantOrderRequest(header, storedLines, requested), true);
});

test('restaurant order replay rejects a changed payment-independent header field', () => {
  assert.equal(
    isSameRestaurantOrderRequest(header, storedLines, { ...requested, tableId: 'table-b' }),
    false,
  );
});

test('restaurant order replay rejects a changed line quantity or modifier', () => {
  const changedQuantity = {
    ...requested,
    lines: requested.lines.map((line, index) => index === 0 ? { ...line, quantity: 2 } : line),
  };
  assert.equal(isSameRestaurantOrderRequest(header, storedLines, changedQuantity), false);

  const changedModifier = {
    ...requested,
    lines: requested.lines.map((line) => line.productId === 'menu-tea'
      ? { ...line, modifiers: [{ size: 'small', sugar: 'less' }] }
      : line),
  };
  assert.equal(isSameRestaurantOrderRequest(header, storedLines, changedModifier), false);
});

test('restaurant order replay rejects a different item set', () => {
  assert.equal(
    isSameRestaurantOrderRequest(header, storedLines.slice(0, 1), requested),
    false,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { isSameRestaurantSettlementReplay } from './restaurantSettlementReplay.ts';

const saved = {
  invoiceNo: 'R-1001',
  warehouseId: 'warehouse-a',
  currency: 'MMK',
  total: '18500.00',
  items: [
    { product_id: 'menu-tea', qty: '2.000', unit_price: '2500.00', discount_amount: '0.00' },
    { product_id: 'menu-noodle', qty: '1.000', unit_price: '13500.00', discount_amount: '0.00' },
  ],
  payments: [
    { method: 'cash', amount: '10000.00', reference: null },
    { method: 'kpay', amount: '8500.00', reference: 'TX-1' },
  ],
};

const requested = {
  invoiceNo: 'R-1001',
  warehouseId: 'warehouse-a',
  currency: 'MMK',
  total: 18500,
  items: [
    { productId: 'menu-noodle', quantity: 1, unitPrice: 13500, discountAmount: 0 },
    { productId: 'menu-tea', quantity: 2, unitPrice: 2500, discountAmount: 0 },
  ],
  payments: [
    { method: 'kpay', amount: 8500, reference: 'TX-1' },
    { method: 'cash', amount: 10000, reference: null },
  ],
};

test('identical restaurant settlement retry matches item and payment order independently', () => {
  assert.equal(isSameRestaurantSettlementReplay(saved, requested), true);
});

test('settlement replay rejects a different item mix even when the total is unchanged', () => {
  const changedItems = requested.items.map((item) => item.productId === 'menu-noodle'
    ? { ...item, unitPrice: 12500 }
    : { ...item, unitPrice: 3500 });
  assert.equal(isSameRestaurantSettlementReplay(saved, { ...requested, items: changedItems }), false);
});

test('settlement replay rejects changed item quantity, discount or item identity', () => {
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    items: requested.items.map((item) => item.productId === 'menu-tea' ? { ...item, quantity: 3 } : item),
  }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    items: requested.items.map((item) => item.productId === 'menu-tea' ? { ...item, discountAmount: 100 } : item),
  }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    items: requested.items.map((item) => item.productId === 'menu-tea' ? { ...item, productId: 'menu-coffee' } : item),
  }), false);
});

test('settlement replay rejects changed invoice, warehouse, currency or total', () => {
  assert.equal(isSameRestaurantSettlementReplay(saved, { ...requested, invoiceNo: 'R-1002' }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, { ...requested, warehouseId: 'warehouse-b' }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, { ...requested, currency: 'USD' }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, { ...requested, total: 18501 }), false);
});

test('settlement replay rejects changed payment method, amount or reference', () => {
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    payments: requested.payments.map((p) => p.method === 'cash' ? { ...p, method: 'other' } : p),
  }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    payments: requested.payments.map((p) => p.method === 'cash' ? { ...p, amount: 9999 } : p),
  }), false);
  assert.equal(isSameRestaurantSettlementReplay(saved, {
    ...requested,
    payments: requested.payments.map((p) => p.method === 'kpay' ? { ...p, reference: 'TX-2' } : p),
  }), false);
});

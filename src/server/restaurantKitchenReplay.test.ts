import test from 'node:test';
import assert from 'node:assert/strict';
import { isKitchenItemStatusReplay } from './restaurantKitchenReplay.ts';

test('repeating the already-persisted kitchen status is an idempotent replay', () => {
  assert.equal(isKitchenItemStatusReplay('preparing', 'preparing'), true);
  assert.equal(isKitchenItemStatusReplay('ready', 'ready'), true);
  assert.equal(isKitchenItemStatusReplay('served', 'served'), true);
  assert.equal(isKitchenItemStatusReplay('cancelled', 'cancelled'), true);
});

test('a different status is not treated as a replay', () => {
  assert.equal(isKitchenItemStatusReplay('pending', 'preparing'), false);
  assert.equal(isKitchenItemStatusReplay('preparing', 'ready'), false);
  assert.equal(isKitchenItemStatusReplay('ready', 'served'), false);
});

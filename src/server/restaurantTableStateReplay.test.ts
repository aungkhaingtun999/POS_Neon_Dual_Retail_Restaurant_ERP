import test from 'node:test';
import assert from 'node:assert/strict';
import { isRestaurantTableStateReplay } from './restaurantTableStateReplay.ts';

test('an identical manual table state request is a read-only replay', () => {
  assert.equal(isRestaurantTableStateReplay('free', 'free'), true);
  assert.equal(isRestaurantTableStateReplay('reserved', 'reserved'), true);
  assert.equal(isRestaurantTableStateReplay('cleaning', 'cleaning'), true);
});

test('a different manual table state request remains a mutation', () => {
  assert.equal(isRestaurantTableStateReplay('free', 'reserved'), false);
  assert.equal(isRestaurantTableStateReplay('reserved', 'cleaning'), false);
  assert.equal(isRestaurantTableStateReplay('cleaning', 'free'), false);
});

test('occupied is never treated as a manual state replay', () => {
  assert.equal(isRestaurantTableStateReplay('occupied', 'free'), false);
  assert.equal(isRestaurantTableStateReplay('occupied', 'reserved'), false);
  assert.equal(isRestaurantTableStateReplay('occupied', 'cleaning'), false);
});

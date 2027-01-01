import test from 'node:test';
import assert from 'node:assert/strict';
import { validateStockQuantity } from './quantity.ts';

test('accepts positive quantities with up to three decimal places', () => {
  for (const value of [0.001, 0.1, 1, 1.125, 999999999999999 / 1]) {
    assert.equal(validateStockQuantity(value), value);
  }
});

test('rejects invalid, over-precision and out-of-range quantities', () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.0001, 1.2345, 1_000_000_000_000_000]) {
    assert.throws(() => validateStockQuantity(value));
  }
});

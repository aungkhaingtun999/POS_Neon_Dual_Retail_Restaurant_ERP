import test from 'node:test';
import assert from 'node:assert/strict';
import { validateStockQuantity } from './quantity.ts';

test('accepts positive quantities with up to three decimal places', () => {
  for (const value of [0.001, 0.1, 1, 1.001, 1.003, 1.125, 12.345, 1e-3, 999999999999999]) {
    assert.equal(validateStockQuantity(value), value);
  }
});

test('rejects invalid, over-precision and out-of-range quantities', () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.0001, 1.0001, 1.2345, 1e-4, 1_000_000_000_000_000]) {
    assert.throws(() => validateStockQuantity(value));
  }
});

test('reports the requested field for precision errors', () => {
  assert.throws(() => validateStockQuantity(1.2345, 'recipe quantity'), /recipe quantity/);
});

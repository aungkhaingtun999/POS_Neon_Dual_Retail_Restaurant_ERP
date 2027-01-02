import test from 'node:test';
import assert from 'node:assert/strict';
import { roundMoneyHalfUp } from './money.ts';

test('rounds decimal ties half-up to two places', () => {
  assert.equal(roundMoneyHalfUp(1.005), 1.01);
  assert.equal(roundMoneyHalfUp(2.675), 2.68);
  assert.equal(roundMoneyHalfUp(10.004), 10);
  assert.equal(roundMoneyHalfUp(10.005), 10.01);
});

test('supports small and exponential numeric values', () => {
  assert.equal(roundMoneyHalfUp(1e-3), 0);
  assert.equal(roundMoneyHalfUp(1.005e2), 100.5);
});

test('rejects negative and non-finite amounts', () => {
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => roundMoneyHalfUp(value), /Invalid amount/);
  }
});

test('rejects amounts whose cents cannot be represented exactly by JavaScript', () => {
  assert.throws(() => roundMoneyHalfUp(1e308), /exact cent range/);
  assert.throws(() => roundMoneyHalfUp(90_071_992_547_409.92), /exact cent range/);
});

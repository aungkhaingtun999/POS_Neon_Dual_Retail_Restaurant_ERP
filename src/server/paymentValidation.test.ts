import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePaymentMethod } from './paymentValidation.ts';

test('normalizes supported manual payment methods', () => {
  assert.equal(normalizePaymentMethod('Cash'), 'cash');
  assert.equal(normalizePaymentMethod('KPay'), 'kpay');
  assert.equal(normalizePaymentMethod('Wave Money'), 'wave_money');
  assert.equal(normalizePaymentMethod('other'), 'other');
});

test('rejects unsupported payment methods', () => {
  for (const value of ['', 'card', 'crypto', null, undefined]) {
    assert.throws(() => normalizePaymentMethod(value), /Unsupported payment method/);
  }
});

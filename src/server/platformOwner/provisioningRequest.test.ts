import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSameProvisioningPayload,
  canonicalizeProvisioningRequest,
  ProvisioningInputError,
  provisioningPayloadHash,
} from './provisioningRequest.ts';

const valid = {
  idempotencyKey: '8f8d9f10-6c5e-4f12-9d2c-3f5e7a9b1c20',
  businessName: '  Sample Dual Store  ',
  tenantOwnerEmail: 'tenant-owner@example.invalid',
  businessType: 'dual',
  tier: 'enterprise',
  cycle: 'monthly',
  unitPriceMinor: 95000,
  currency: 'MMK',
  region: 'mm-ygn',
};

test('canonicalizes safe request fields and excludes owner identity', () => {
  const request = canonicalizeProvisioningRequest({
    ...valid,
    ownerUserId: 'attacker-controlled-user',
    ownerEmail: 'attacker@example.invalid',
  });
  assert.equal(request.businessName, 'Sample Dual Store');
  assert.equal(request.businessType, 'dual');
  assert.equal(request.region, 'MM-YGN');
  assert.equal('ownerUserId' in request, false);
  assert.equal('ownerEmail' in request, false);
});

test('requires a valid App Owner-selected tenant-owner email', () => {
  for (const tenantOwnerEmail of ['', 'not-an-email', 'missing-at.example.invalid', 'a'.repeat(250) + '@example.invalid']) {
    assert.throws(
      () => canonicalizeProvisioningRequest({ ...valid, tenantOwnerEmail }),
      ProvisioningInputError,
    );
  }
});

test('binds the approved tenant-owner email into the idempotency payload hash', () => {
  const first = canonicalizeProvisioningRequest(valid);
  const changedOwner = canonicalizeProvisioningRequest({
    ...valid,
    tenantOwnerEmail: 'different-owner@example.invalid',
  });
  assert.notEqual(provisioningPayloadHash(first), provisioningPayloadHash(changedOwner));
});

test('normalizes idempotency UUID casing and Unicode normalization', () => {
  const request = canonicalizeProvisioningRequest({
    ...valid,
    idempotencyKey: valid.idempotencyKey.toUpperCase(),
    businessName: 'Cafe\u0301 Shop',
  });
  assert.equal(request.idempotencyKey, valid.idempotencyKey);
  assert.equal(request.businessName, 'Café Shop');
});

test('counts Unicode code points consistently with PostgreSQL char_length', () => {
  const emojiName = Array.from({ length: 100 }, () => '😀').join('');
  const request = canonicalizeProvisioningRequest({ ...valid, businessName: emojiName });
  assert.equal([...request.businessName].length, 100);
});

test('rejects invalid request shape, key, name, business type, tier and cycle', () => {
  for (const input of [
    null,
    [],
    { ...valid, idempotencyKey: 'not-a-uuid' },
    { ...valid, businessName: 'x' },
    { ...valid, businessType: 'unknown' },
    { ...valid, tier: 'root' },
    { ...valid, cycle: 'weekly' },
  ]) {
    assert.throws(() => canonicalizeProvisioningRequest(input), ProvisioningInputError);
  }
});

test('rejects unsafe, fractional or negative minor-unit prices and unsupported currency', () => {
  for (const unitPriceMinor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.throws(
      () => canonicalizeProvisioningRequest({ ...valid, unitPriceMinor }),
      ProvisioningInputError,
    );
  }
  assert.throws(
    () => canonicalizeProvisioningRequest({ ...valid, currency: 'USD' }),
    ProvisioningInputError,
  );
});

test('computes stable hashes for canonical retries', () => {
  const first = canonicalizeProvisioningRequest(valid);
  const second = canonicalizeProvisioningRequest({ ...valid, businessName: 'Sample Dual Store', region: 'MM-YGN' });
  assert.equal(provisioningPayloadHash(first), provisioningPayloadHash(second));
});

test('rejects idempotency-key reuse with a different payload', () => {
  const first = canonicalizeProvisioningRequest(valid);
  const changed = canonicalizeProvisioningRequest({ ...valid, businessName: 'Different Store' });
  assert.throws(
    () => assertSameProvisioningPayload(provisioningPayloadHash(first), provisioningPayloadHash(changed)),
    /different provisioning request/,
  );
});

test('accepts exact same-payload retry and rejects malformed stored hashes', () => {
  const hash = provisioningPayloadHash(canonicalizeProvisioningRequest(valid));
  assert.doesNotThrow(() => assertSameProvisioningPayload(hash, hash));
  assert.throws(() => assertSameProvisioningPayload('invalid', hash), ProvisioningInputError);
});

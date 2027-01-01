import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTrustProxyHops } from './proxyTrust.ts';

test('defaults to no trusted proxy hops when unset or blank', () => {
  assert.equal(parseTrustProxyHops(undefined), 0);
  assert.equal(parseTrustProxyHops(''), 0);
  assert.equal(parseTrustProxyHops('   '), 0);
});

test('accepts bounded non-negative integer hop counts', () => {
  assert.equal(parseTrustProxyHops('0'), 0);
  assert.equal(parseTrustProxyHops('1'), 1);
  assert.equal(parseTrustProxyHops('10'), 10);
});

test('rejects invalid, fractional, negative and excessive hop counts', () => {
  for (const value of ['abc', '1.5', '-1', '11', 'Infinity']) {
    assert.throws(() => parseTrustProxyHops(value), /TRUST_PROXY_HOPS/);
  }
});

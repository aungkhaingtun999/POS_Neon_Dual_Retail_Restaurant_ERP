import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimitBucketKey } from './rateLimitKey.ts';

test('rate-limit identifiers are keyed, opaque and stable for one client bucket', () => {
  const a = createRateLimitBucketKey('google-start', '192.0.2.10', 'a-secret-key-with-at-least-32-characters');
  const b = createRateLimitBucketKey('google-start', '192.0.2.10', 'a-secret-key-with-at-least-32-characters');
  const c = createRateLimitBucketKey('google-callback', '192.0.2.10', 'a-secret-key-with-at-least-32-characters');
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, '192.0.2.10');
});

test('rejects a missing or weak HMAC key', () => {
  assert.throws(() => createRateLimitBucketKey('route', 'ip', ''), /at least 32/);
  assert.throws(() => createRateLimitBucketKey('route', 'ip', 'short'), /at least 32/);
});

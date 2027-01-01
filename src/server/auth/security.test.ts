import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSessionCookie,
  createOpaqueToken,
  equalTokenHashes,
  hashToken,
  sessionCookie,
} from './security.ts';

test('opaque session tokens are random, URL-safe and 256-bit', () => {
  const a = createOpaqueToken();
  const b = createOpaqueToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
});

test('session tokens are stored as SHA-256 hashes, not plaintext', () => {
  const token = createOpaqueToken();
  const hash = hashToken(token);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.notEqual(hash, token);
  assert.equal(equalTokenHashes(hash, hashToken(token)), true);
  assert.equal(equalTokenHashes(hash, hashToken(createOpaqueToken())), false);
});

test('hash comparison rejects malformed values', () => {
  assert.equal(equalTokenHashes('bad', 'bad'), false);
});

test('session cookie is HttpOnly, host-only, path-root and SameSite=Lax', () => {
  const cookie = sessionCookie(createOpaqueToken(), 3600);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Max-Age=3600/);
  assert.doesNotMatch(cookie, /; Domain=/i);
});

test('cookie clearing expires the session cookie', () => {
  assert.match(clearSessionCookie(), /Max-Age=0/);
});

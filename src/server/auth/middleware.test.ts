import test from 'node:test';
import assert from 'node:assert/strict';
import { requirePlatformOwner, type PlatformOwnerGuardRequest } from './platformOwnerGuard.ts';

function responseRecorder() {
  let statusCode = 200;
  let body: unknown;
  return {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(value: unknown) {
      body = value;
      return this;
    },
    get statusCode() { return statusCode; },
    get body() { return body; },
  };
}

test('App Owner guard rejects a request without a verified session principal', () => {
  const res = responseRecorder();
  let nextCalled = false;
  requirePlatformOwner({} as PlatformOwnerGuardRequest, res as never, () => { nextCalled = true; });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: 'Sign-in required.' });
  assert.equal(nextCalled, false);
});

test('App Owner guard rejects a non-owner principal', () => {
  const res = responseRecorder();
  let nextCalled = false;
  const req = { auth: { isPlatformOwner: false } } as PlatformOwnerGuardRequest;
  requirePlatformOwner(req, res as never, () => { nextCalled = true; });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, { error: 'Active App Owner authorization is required.' });
  assert.equal(nextCalled, false);
});

test('App Owner guard allows only a principal marked by the server session query', () => {
  const res = responseRecorder();
  let nextCalled = false;
  const req = { auth: { isPlatformOwner: true } } as PlatformOwnerGuardRequest;
  requirePlatformOwner(req, res as never, () => { nextCalled = true; });
  assert.equal(res.statusCode, 200);
  assert.equal(nextCalled, true);
});

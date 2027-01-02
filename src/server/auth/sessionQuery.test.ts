import test from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_AUTH_QUERY } from './sessionQuery.ts';

test('session validation atomically touches only active, unexpired, unrevoked sessions', () => {
  assert.match(SESSION_AUTH_QUERY, /^\s*UPDATE public\.auth_sessions AS s/m);
  assert.match(SESSION_AUTH_QUERY, /s\.revoked_at IS NULL/);
  assert.match(SESSION_AUTH_QUERY, /s\.expires_at > now\(\)/);
  assert.match(SESSION_AUTH_QUERY, /u\.status = 'active'/);
  assert.match(SESSION_AUTH_QUERY, /s\.session_token_hash = \$1/);
  assert.match(SESSION_AUTH_QUERY, /RETURNING u\.id AS user_id/);
});

test('session validation resolves platform-owner status from active server-side authorization', () => {
  assert.match(SESSION_AUTH_QUERY, /FROM public\.platform_owner_authorizations AS po/);
  assert.match(SESSION_AUTH_QUERY, /po\.status = 'active'/);
  assert.match(SESSION_AUTH_QUERY, /po\.user_id = u\.id/);
});

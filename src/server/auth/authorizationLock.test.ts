import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { acquireUserAuthorizationLock, authorizationLockKey } from './authorizationLock.ts';

test('authorization lock key is stable, namespaced and does not expose the user ID', () => {
  const userId = 'synthetic-user-0001';
  const first = authorizationLockKey(userId);
  assert.equal(authorizationLockKey(userId), first);
  assert.match(first, /^-?\d+$/);
  assert.notEqual(first, userId);
  assert.notEqual(authorizationLockKey('synthetic-user-0002'), first);
});

test('authorization lock key rejects empty or whitespace-only identities', () => {
  assert.throws(() => authorizationLockKey(''));
  assert.throws(() => authorizationLockKey('   '));
});

test('lock primitive acquires a transaction-scoped PostgreSQL advisory lock', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const fakeClient = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Pick<PoolClient, 'query'>;

  await acquireUserAuthorizationLock(fakeClient, 'synthetic-user-0001');
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /pg_catalog\.pg_advisory_xact_lock\(\$1::bigint\)/);
  assert.deepEqual(calls[0].values, [authorizationLockKey('synthetic-user-0001')]);
});

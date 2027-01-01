import test from 'node:test';
import assert from 'node:assert/strict';
import { revokeSessionWithAuthorizationLock } from './revokeSession.ts';

function fixture(options: { lookupUserId?: string | null; currentSession?: boolean; updateCount?: number } = {}) {
  const events: string[] = [];
  let businessConnects = 0;
  const businessClient = {
    query: async (sql: string) => {
      events.push(`business:${sql.trim().split(/\\s+/).slice(0, 4).join(' ')}`);
      return { rows: [], rowCount: 1 };
    },
    release: () => events.push('business:release'),
  };
  const authClient = {
    query: async (sql: string) => {
      const normalized = sql.trim().replace(/\\s+/g, ' ');
      events.push(`auth:${normalized.slice(0, 42)}`);
      if (/SELECT id,user_id/.test(normalized)) {
        return options.currentSession === false
          ? { rows: [], rowCount: 0 }
          : { rows: [{ id: 'synthetic-session-id', user_id: 'synthetic-user-id' }], rowCount: 1 };
      }
      if (/UPDATE public\\.auth_sessions/.test(normalized)) {
        return { rows: [], rowCount: options.updateCount ?? 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => events.push('auth:release'),
  };
  const authPool = {
    query: async () => ({
      rows: options.lookupUserId === null
        ? []
        : [{ user_id: options.lookupUserId ?? 'synthetic-user-id' }],
      rowCount: options.lookupUserId === null ? 0 : 1,
    }),
    connect: async () => authClient,
  };
  const businessPool = {
    connect: async () => {
      businessConnects += 1;
      return businessClient;
    },
  };
  return { events, authPool, businessPool, get businessConnects() { return businessConnects; } };
}

test('logout takes the user lock, rechecks the exact session, and commits revocation before releasing the lock', async () => {
  const f = fixture();
  const revoked = await revokeSessionWithAuthorizationLock('synthetic-token-hash', f.businessPool as never, f.authPool as never);
  assert.equal(revoked, true);
  const lock = f.events.findIndex((event) => event.includes('pg_advisory_xact_lock'));
  const authBegin = f.events.findIndex((event) => event === 'auth:BEGIN');
  const recheck = f.events.findIndex((event) => event.includes('SELECT id,user_id'));
  const update = f.events.findIndex((event) => event.includes('UPDATE public.auth_sessions'));
  const authCommit = f.events.findIndex((event) => event === 'auth:COMMIT');
  const businessCommit = f.events.findIndex((event) => event === 'business:COMMIT');
  assert.ok(lock >= 0 && authBegin > lock && recheck > authBegin && update > recheck);
  assert.ok(authCommit > update && businessCommit > authCommit);
  assert.equal(f.businessConnects, 1);
});

test('already absent or revoked session returns false without opening a business transaction', async () => {
  const f = fixture({ lookupUserId: null });
  const revoked = await revokeSessionWithAuthorizationLock('synthetic-token-hash', f.businessPool as never, f.authPool as never);
  assert.equal(revoked, false);
  assert.equal(f.businessConnects, 0);
});

test('session that became revoked before authoritative recheck returns false', async () => {
  const f = fixture({ currentSession: false });
  const revoked = await revokeSessionWithAuthorizationLock('synthetic-token-hash', f.businessPool as never, f.authPool as never);
  assert.equal(revoked, false);
  assert.ok(f.events.includes('auth:COMMIT'));
  assert.ok(f.events.includes('business:COMMIT'));
});

test('failed revocation rolls back and rejects instead of claiming success', async () => {
  const f = fixture({ updateCount: 0 });
  await assert.rejects(
    revokeSessionWithAuthorizationLock('synthetic-token-hash', f.businessPool as never, f.authPool as never),
    /could not be confirmed/,
  );
  assert.ok(f.events.includes('auth:ROLLBACK'));
  assert.ok(f.events.includes('business:ROLLBACK'));
});

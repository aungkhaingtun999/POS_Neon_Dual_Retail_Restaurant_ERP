import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import type { AuthorizationPrincipal } from './authorizationPrincipal.ts';
import {
  PlatformOwnerAuthorizationError,
  runWithPlatformOwnerAuthorization,
} from './platformOwnerAuthorization.ts';

const principal: AuthorizationPrincipal = {
  userId: 'synthetic-user-1',
  googleSub: 'synthetic-google-sub-1',
  email: 'owner@example.invalid',
  isPlatformOwner: true,
  sessionTokenHash: 'synthetic-session-hash',
};

function fakeClient(options: {
  sessionRows?: number;
  ownerRows?: number;
  failRollback?: boolean;
} = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const released: boolean[] = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      if (sql === 'ROLLBACK' && options.failRollback) throw new Error('synthetic rollback failure');
      if (sql.includes('FROM public.auth_sessions')) {
        return { rowCount: options.sessionRows ?? 1, rows: [{ session_id: 'synthetic-session-1' }] };
      }
      if (sql.includes('FROM public.platform_owner_authorizations')) {
        return { rowCount: options.ownerRows ?? 1, rows: [{ id: 'synthetic-owner-auth-1' }] };
      }
      return { rowCount: null, rows: [] };
    },
    release(destroy?: boolean) { released.push(destroy === true); },
  };
  return {
    client: client as unknown as Pick<PoolClient, 'query' | 'release'>,
    calls,
    released,
  };
}

test('revalidates exact session and active App Owner ledger while holding row locks', async () => {
  const fake = fakeClient();
  let protectedWork = false;
  const result = await runWithPlatformOwnerAuthorization(principal, fake.client, async () => {
    protectedWork = true;
    return 'business-commit-confirmed';
  });

  assert.equal(result, 'business-commit-confirmed');
  assert.equal(protectedWork, true);
  assert.equal(fake.calls[0].sql, 'BEGIN');
  assert.match(fake.calls[1].sql, /FOR SHARE OF s,u/);
  assert.deepEqual(fake.calls[1].values, [
    'synthetic-session-hash', 'synthetic-user-1', 'synthetic-google-sub-1',
  ]);
  assert.match(fake.calls[2].sql, /status='active'\s+FOR SHARE/);
  assert.deepEqual(fake.calls[2].values, ['synthetic-user-1']);
  assert.equal(fake.calls[3].sql, 'ROLLBACK');
});

test('rejects an expired or revoked session before protected work', async () => {
  const fake = fakeClient({ sessionRows: 0 });
  let protectedWork = false;
  await assert.rejects(
    runWithPlatformOwnerAuthorization(principal, fake.client, async () => {
      protectedWork = true;
    }),
    (error: unknown) => error instanceof PlatformOwnerAuthorizationError && error.statusCode === 401,
  );
  assert.equal(protectedWork, false);
  assert.equal(fake.calls.at(-1)?.sql, 'ROLLBACK');
});

test('rejects a missing or revoked App Owner ledger row', async () => {
  const fake = fakeClient({ ownerRows: 0 });
  let protectedWork = false;
  await assert.rejects(
    runWithPlatformOwnerAuthorization(principal, fake.client, async () => {
      protectedWork = true;
    }),
    (error: unknown) => error instanceof PlatformOwnerAuthorizationError && error.statusCode === 403,
  );
  assert.equal(protectedWork, false);
  assert.equal(fake.calls.at(-1)?.sql, 'ROLLBACK');
});

test('rejects incomplete principals without opening a transaction', async () => {
  const fake = fakeClient();
  await assert.rejects(
    runWithPlatformOwnerAuthorization({ ...principal, sessionTokenHash: '' }, fake.client, async () => 'no'),
    (error: unknown) => error instanceof PlatformOwnerAuthorizationError && error.statusCode === 401,
  );
  assert.equal(fake.calls.length, 0);
});

test('destroys the auth connection when releasing row locks fails', async () => {
  const fake = fakeClient({ failRollback: true });
  let destroyed = false;
  const result = await runWithPlatformOwnerAuthorization(principal, fake.client, async () => 'committed', () => {
    destroyed = true;
  });
  assert.equal(result, 'committed');
  assert.equal(destroyed, true);
  assert.deepEqual(fake.released, [true]);
});

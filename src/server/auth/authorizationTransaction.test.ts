import test from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { finishReadOnlyAuthorizationTransaction } from './authorizationTransaction.ts';

test('read-only authorization transaction rolls back after protected business commit', async () => {
  const events: string[] = [];
  const client = {
    query: async (sql: string) => { events.push(sql); return { rows: [], rowCount: 0 }; },
    release: (destroy?: boolean) => events.push(`release:${String(destroy ?? false)}`),
  } as unknown as Pick<PoolClient, 'query' | 'release'>;

  const destroyed = await finishReadOnlyAuthorizationTransaction(client);
  assert.equal(destroyed, false);
  assert.deepEqual(events, ['ROLLBACK']);
});

test('failed authorization transaction cleanup destroys connection without throwing', async () => {
  const events: string[] = [];
  const client = {
    query: async (sql: string) => { events.push(sql); throw new Error('synthetic connection failure'); },
    release: (destroy?: boolean) => events.push(`release:${String(destroy ?? false)}`),
  } as unknown as Pick<PoolClient, 'query' | 'release'>;

  const destroyed = await finishReadOnlyAuthorizationTransaction(client);
  assert.equal(destroyed, true);
  assert.deepEqual(events, ['ROLLBACK', 'release:true']);
});

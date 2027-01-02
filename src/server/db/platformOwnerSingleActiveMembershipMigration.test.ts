import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../migrations/017_one_active_tenant_membership_per_user.sql', import.meta.url),
  'utf8',
);

test('blocks migration when legacy users already have multiple active memberships', () => {
  assert.match(migration, /GROUP BY user_id/);
  assert.match(migration, /HAVING count\(\*\) > 1/);
  assert.match(migration, /manual reconciliation/);
});

test('enforces one active membership per user under concurrent writers', () => {
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS tenant_memberships_one_active_tenant_per_user/);
  assert.match(migration, /ON public\.tenant_memberships \(user_id\)/);
  assert.match(migration, /WHERE status='active'/);
});

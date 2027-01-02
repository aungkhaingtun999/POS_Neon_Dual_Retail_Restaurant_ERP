import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../migrations/016_platform_owner_membership_identity_check.sql', import.meta.url),
  'utf8',
);

test('keeps ordinary membership reads self-scoped and grants owner-only cross-user checks', () => {
  assert.match(migration, /platform_owner_membership_identity_check/);
  assert.match(migration, /FOR SELECT TO pos_neon_auth/);
  assert.match(migration, /owner_auth\.status='active'/);
  assert.match(migration, /app\.current_user_id/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /lock the exact active session, active user, and owner authorization row FOR/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../migrations/013_platform_owner_membership_writer.sql', import.meta.url),
  'utf8',
);

test('membership writer requires a restricted dedicated Auth runtime role', () => {
  assert.match(migration, /pos_neon_auth must exist before migration 013/);
  assert.match(migration, /role_info\.rolsuper OR role_info\.rolbypassrls/);
  assert.match(migration, /GRANT INSERT ON TABLE public\.tenant_memberships TO pos_neon_auth/);
  assert.doesNotMatch(migration, /GRANT\s+(?:SELECT,\s*)?UPDATE\s+ON TABLE public\.tenant_memberships TO pos_neon_auth/i);
  assert.doesNotMatch(migration, /GRANT\s+(?:SELECT,\s*)?DELETE\s+ON TABLE public\.tenant_memberships TO pos_neon_auth/i);
});

test('only active owner memberships approved by an active App Owner can be inserted', () => {
  assert.match(migration, /FOR INSERT TO pos_neon_auth/);
  assert.match(migration, /role = 'owner'/);
  assert.match(migration, /status = 'active'/);
  assert.match(migration, /approved_at IS NOT NULL/);
  assert.match(migration, /approved_by::text = NULLIF\(current_setting\('app\.current_user_id', true\), ''\)/);
  assert.match(migration, /owner_auth\.status = 'active'/);
});

test('RLS remains forced and migration does not weaken existing membership reads', () => {
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.doesNotMatch(migration, /DISABLE ROW LEVEL SECURITY/i);
  assert.doesNotMatch(migration, /DROP POLICY IF EXISTS auth_user_membership_read/i);
});

test('application must verify owner session and tenant owner binding outside RLS', () => {
  assert.match(migration, /Verify the exact live App Owner session/);
  assert.match(migration, /Resolve target owner user_id from server-side app_users/);
  assert.match(migration, /tenants\.owner_user_id equals that target user_id/);
  assert.match(migration, /Commit the Business tenant\/subscription transaction before this Auth insert/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../migrations/015_platform_owner_provisioning_runtime.sql', import.meta.url),
  'utf8',
);

test('requires a restricted, non-inheriting dedicated provisioning login', () => {
  assert.match(migration, /pos_neon_provisioner must be provisioned out-of-band/);
  assert.match(migration, /rolsuper OR role_info\.rolbypassrls OR role_info\.rolcreaterole/);
  assert.match(migration, /ALTER ROLE pos_neon_provisioner NOINHERIT/);
});

test('provisioner receives only tenant and subscription select/insert grants', () => {
  assert.match(migration, /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM pos_neon_provisioner/);
  assert.match(migration, /GRANT SELECT,INSERT ON TABLE public\.tenants,public\.subscriptions TO pos_neon_provisioner/);
  assert.doesNotMatch(migration, /GRANT[^;]*UPDATE[^;]*pos_neon_provisioner/is);
  assert.doesNotMatch(migration, /GRANT[^;]*DELETE[^;]*pos_neon_provisioner/is);
});

test('blocks legacy case-variant duplicate owner emails before creating the unique index', () => {
  assert.match(migration, /duplicate tenant owner emails require manual reconciliation/);
  assert.match(migration, /GROUP BY lower\(owner_email\)/);
  assert.match(migration, /HAVING count\(\*\) > 1/);
});

test('enforces case-insensitive owner email uniqueness for concurrent requests', () => {
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS tenants_owner_email_lower_uniq/);
  assert.match(migration, /lower\(owner_email\)/);
});

test('replaces caller-controlled platform_admin GUC policy branches', () => {
  assert.match(migration, /current_user='pos_neon_provisioner'/);
  assert.match(migration, /DROP POLICY IF EXISTS tenants_select_policy/);
  assert.match(migration, /DROP POLICY IF EXISTS tenants_write_admin_only/);
  assert.match(migration, /DROP POLICY IF EXISTS sub_tenant_iso/);
  assert.match(migration, /DROP POLICY IF EXISTS sub_admin_write/);
  assert.doesNotMatch(migration, /current_setting\('app\.role'::text, true\) = ANY/);
});

test('documents the dedicated connection secret and negative privilege tests', () => {
  assert.match(migration, /PROVISIONING_DATABASE_URL/);
  assert.match(migration, /pos_neon_app cannot read all tenants or write tenants\/subscriptions/);
  assert.match(migration, /Never expose it to Vite\/browser variables/);
});

test('keeps the durable ledger inside the Auth-only runtime privilege allowlist', () => {
  const databaseRuntime = readFileSync(
    new URL('../db.ts', import.meta.url),
    'utf8',
  );
  assert.match(databaseRuntime, /platform_owner_provisioning_requests/);
});

test('runtime verification rejects provisioner sequence and SECURITY DEFINER privileges', () => {
  const databaseRuntime = readFileSync(
    new URL('../db.ts', import.meta.url),
    'utf8',
  );
  assert.match(databaseRuntime, /has_executable_security_definer_functions/);
  assert.match(databaseRuntime, /has_any_sequence_privileges/);
  assert.match(databaseRuntime, /provisionerRole\.has_executable_security_definer_functions/);
  assert.match(databaseRuntime, /provisionerRole\.has_any_sequence_privileges/);
});

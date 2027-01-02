import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../migrations/014_platform_owner_provisioning_ledger.sql', import.meta.url),
  'utf8',
);

test('provisioning ledger has a unique idempotency key and canonical payload digest', () => {
  assert.match(migration, /idempotency_key uuid NOT NULL UNIQUE/);
  assert.match(migration, /payload_hash char\(64\) NOT NULL/);
  assert.match(migration, /payload_hash ~ '\^\[0-9a-f\]\{64\}\$'/);
});

test('provisioning ledger records durable Business and Auth commit evidence', () => {
  assert.match(migration, /tenant_id text\s+REFERENCES public\.tenants/);
  assert.match(migration, /business_committed_at timestamptz/);
  assert.match(migration, /membership_committed_at timestamptz/);
  assert.match(migration, /completed_at timestamptz/);
  assert.match(migration, /CHECK \(\(tenant_id IS NULL\) = \(business_committed_at IS NULL\)\)/);
  assert.match(migration, /membership_committed_at IS NULL OR business_committed_at IS NOT NULL/);
  assert.match(migration, /completed_at IS NULL OR membership_committed_at IS NOT NULL/);
});

test('only the dedicated Auth runtime can read and mutate the ledger', () => {
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE public\.platform_owner_provisioning_requests\s+FROM PUBLIC, pos_neon_app/);
  assert.match(migration, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.platform_owner_provisioning_requests\s+TO pos_neon_auth/);
  assert.doesNotMatch(migration, /GRANT[^;]*DELETE ON TABLE public\.platform_owner_provisioning_requests/is);
});

test('forced RLS scopes ledger rows to the active requesting App Owner', () => {
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /requested_by::text = NULLIF\(current_setting\('app\.current_user_id', true\), ''\)/);
  assert.match(migration, /owner_auth\.status = 'active'/);
});

test('ledger guidance forbids client-controlled evidence and row-unlocked transitions', () => {
  assert.match(migration, /Never accept state, tenant_id, commit timestamps, or payload_hash from a/);
  assert.match(migration, /SELECT it FOR UPDATE/);
  assert.match(migration, /Do not delete ledger rows/);
});

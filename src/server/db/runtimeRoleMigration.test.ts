import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration008 = readFileSync(new URL('../../../migrations/008_least_privilege_runtime_role.sql', import.meta.url), 'utf8');
const migration010 = readFileSync(new URL('../../../migrations/010_dedicated_auth_runtime_role.sql', import.meta.url), 'utf8');

test('business runtime migration requires a Neon-managed restricted role and closes default grants', () => {
  assert.match(migration008, /pos_neon_app must be provisioned as a restricted Neon role/);
  assert.doesNotMatch(migration008, /CREATE ROLE pos_neon_app/);
  assert.doesNotMatch(migration008, /ALTER ROLE pos_neon_app NOSUPERUSER/);
  assert.match(migration008, /ALTER ROLE pos_neon_app NOINHERIT/);
  assert.match(migration008, /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM pos_neon_app/);
  assert.match(migration008, /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM pos_neon_app/);
});

test('auth runtime migration revokes broad grants before granting auth-only access', () => {
  assert.match(migration010, /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM pos_neon_auth/);
  assert.match(migration010, /REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM pos_neon_auth/);
  assert.match(migration010, /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM pos_neon_auth/);
  assert.match(migration010, /ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM pos_neon_auth/);
  assert.match(migration010, /GRANT SELECT ON TABLE public\.tenant_memberships TO pos_neon_auth/);
  assert.match(migration010, /GRANT INSERT ON TABLE public\.auth_audit_events TO pos_neon_auth/);
});

test('auth membership and audit tables enforce verified-user RLS context', () => {
  assert.match(migration010, /ALTER TABLE public\.tenant_memberships ENABLE ROW LEVEL SECURITY/);
  assert.match(migration010, /ALTER TABLE public\.tenant_memberships FORCE ROW LEVEL SECURITY/);
  assert.match(migration010, /user_id::text = NULLIF\(current_setting\('app\.current_user_id', true\), ''\)/);
  assert.match(migration010, /ALTER TABLE public\.auth_audit_events ENABLE ROW LEVEL SECURITY/);
  assert.match(migration010, /ALTER TABLE public\.auth_audit_events FORCE ROW LEVEL SECURITY/);
});

test('auth application queries set verified-user context before membership access', () => {
  const db = readFileSync(new URL('../db.ts', import.meta.url), 'utf8');
  const middleware = readFileSync(new URL('../auth/middleware.ts', import.meta.url), 'utf8');
  const router = readFileSync(new URL('../auth/router.ts', import.meta.url), 'utf8');
  assert.match(db, /set_config\('app\.current_user_id', \$1, true\).*?const authorization = await authClient\.query/s);
  assert.match(middleware, /set_config\('app\.current_user_id', \$1, true\).*?FROM public\.tenant_memberships/s);
  assert.match(router, /set_config\('app\.current_user_id', \$1, true\).*?FROM public\.tenant_memberships/s);
});

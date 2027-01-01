-- Provision a least-privilege Express runtime role.
-- Run only after reviewing this script. Set the role password separately
-- in Neon Console / secret manager; never commit or paste it into chat.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_neon_app') THEN
    CREATE ROLE pos_neon_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

ALTER ROLE pos_neon_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT CONNECT ON DATABASE pos_firebase_backup TO pos_neon_app;
GRANT USAGE ON SCHEMA public TO pos_neon_app;

-- Business runtime must never access server-managed authentication tables.
-- Keep this exclusion here as well as in migration 010 so reapplying 008
-- cannot silently restore auth-table privileges to pos_neon_app.
DO $grant$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT tablename
      FROM pg_tables
     WHERE schemaname = 'public'
       AND tablename NOT IN (
         'app_users','tenant_memberships','auth_sessions','auth_audit_events',
         'platform_owner_authorizations','auth_oauth_transactions','auth_rate_limits',
         'stock_movements'
       )
  LOOP
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO pos_neon_app',
      item.tablename
    );
  END LOOP;
END $grant$;

DO $grant$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT sequence_name
      FROM information_schema.sequences
     WHERE sequence_schema = 'public'
       AND sequence_name <> 'auth_audit_events_id_seq'
  LOOP
    EXECUTE format(
      'GRANT USAGE, SELECT ON SEQUENCE public.%I TO pos_neon_app',
      item.sequence_name
    );
  END LOOP;
END $grant$;

-- The catalog inspection confirms gl_accounts is a global chart-of-accounts
-- reference table (no tenant_id; account_code is its primary key). Runtime
-- services may read it, but must not mutate the shared chart.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.gl_accounts FROM pos_neon_app;
GRANT SELECT ON TABLE public.gl_accounts TO pos_neon_app;

-- Do not grant CREATE on schema, membership in owner roles, or BYPASSRLS.
COMMIT;

-- REQUIRED OUT-OF-BAND STEPS (Neon Console, not this migration):
-- 1. Set a unique high-entropy password for pos_neon_app.
-- 2. Build the runtime DATABASE_URL using pos_neon_app credentials.
-- 3. Verify with the new connection:
--    SELECT current_user, r.rolsuper, r.rolbypassrls, r.rolcreaterole
--    FROM pg_roles r WHERE r.rolname=current_user;
--    Expected: pos_neon_app, false, false, false.
-- 4. Verify a tenant-scoped query with no app.current_tenant_id returns zero rows.
-- 5. Verify cross-tenant read/write attempts fail or return zero rows.
-- 6. Only then use this role in Express.
--
-- Note: gl_accounts has no tenant_id column and appears to be a global chart
-- of accounts. Its RLS-off state is recorded for explicit product/schema review.

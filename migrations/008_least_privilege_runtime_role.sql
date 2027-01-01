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

-- Runtime role gets data access but never ownership or schema/role administration.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pos_neon_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO pos_neon_app;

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

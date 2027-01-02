-- Least-privilege Express business runtime role.
-- Neon-managed roles must be provisioned out-of-band (Neon Console/API) because
-- a database owner cannot change SUPERUSER/BYPASSRLS attributes with ALTER ROLE.
-- Create pos_neon_app as a restricted read_write role on pos_firebase_backup/public,
-- set its password out-of-band, then run this migration as the database owner.
BEGIN;

DO $role$
DECLARE role_info record;
BEGIN
  SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    INTO role_info
    FROM pg_roles
   WHERE rolname = 'pos_neon_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pos_neon_app must be provisioned as a restricted Neon role before migration 008';
  END IF;
  IF role_info.rolsuper OR role_info.rolbypassrls OR role_info.rolcreaterole
     OR role_info.rolcreatedb OR role_info.rolreplication OR NOT role_info.rolcanlogin THEN
    RAISE EXCEPTION 'pos_neon_app has unsafe role attributes; refuse runtime privilege provisioning';
  END IF;
END $role$;

-- NOINHERIT is a role attribute the database owner can safely enforce.
ALTER ROLE pos_neon_app NOINHERIT;
-- Remove Neon role API's broad default grants; this migration explicitly grants
-- only the tables/sequences that already exist and are approved for business use.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM pos_neon_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM pos_neon_app;

GRANT CONNECT ON DATABASE pos_firebase_backup TO pos_neon_app;
GRANT USAGE ON SCHEMA public TO pos_neon_app;

-- Business runtime must never access server-managed authentication tables or
-- the append-only stock movement ledger through this broad table loop.
-- Keep these exclusions so reapplying 008 cannot restore their DML privileges.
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

-- gl_accounts is a global chart-of-accounts reference table, not tenant data.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.gl_accounts FROM pos_neon_app;
GRANT SELECT ON TABLE public.gl_accounts TO pos_neon_app;

COMMIT;

-- REQUIRED OUT-OF-BAND STEPS (Neon Console/API, not this migration):
-- 1. Create pos_neon_app with restricted read_write access to pos_firebase_backup/public.
-- 2. Set a unique high-entropy password and configure DATABASE_URL in the server secret manager.
-- 3. Verify current_user=pos_neon_app; rolsuper, rolbypassrls, rolcreaterole,
--    rolcreatedb, rolreplication and rolinherit are false; rolcanlogin is true.
-- 4. Verify no public schema CREATE privilege, no table ownership and no role membership.
-- 5. Verify a tenant-scoped query with no app.current_tenant_id returns zero rows.
-- 6. Verify cross-tenant reads/writes fail before using this role in Express.

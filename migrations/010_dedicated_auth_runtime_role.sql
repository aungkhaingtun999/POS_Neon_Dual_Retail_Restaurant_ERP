-- Dedicated least-privilege authentication runtime.
-- Provision pos_neon_auth as a restricted Neon read_write role on public, set
-- its password out-of-band, then run this migration as the database owner.
BEGIN;

DO $role$
DECLARE role_info record;
BEGIN
  SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    INTO role_info
    FROM pg_roles
   WHERE rolname = 'pos_neon_auth';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pos_neon_auth must be provisioned as a restricted Neon role before migration 010';
  END IF;
  IF role_info.rolsuper OR role_info.rolbypassrls OR role_info.rolcreaterole
     OR role_info.rolcreatedb OR role_info.rolreplication OR NOT role_info.rolcanlogin THEN
    RAISE EXCEPTION 'pos_neon_auth has unsafe role attributes; refuse auth privilege provisioning';
  END IF;
END $role$;

ALTER ROLE pos_neon_auth NOINHERIT;
GRANT CONNECT ON DATABASE pos_firebase_backup TO pos_neon_auth;
GRANT USAGE ON SCHEMA public TO pos_neon_auth;

-- Neon-managed read_write roles can receive broad current/default grants.
-- Remove all business-table and future-table access before granting auth-only
-- privileges below. This also keeps future business tables closed by default.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM pos_neon_auth;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM pos_neon_auth;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM pos_neon_auth;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM pos_neon_auth;

-- Remove every auth-table privilege from PUBLIC and the business runtime role.
REVOKE ALL PRIVILEGES ON TABLE
  public.app_users,
  public.tenant_memberships,
  public.auth_sessions,
  public.auth_audit_events,
  public.platform_owner_authorizations,
  public.auth_oauth_transactions
FROM PUBLIC, pos_neon_app;

-- Auth runtime: only the operations used by OAuth/session middleware.
GRANT SELECT, INSERT, UPDATE ON TABLE public.app_users TO pos_neon_auth;
GRANT SELECT ON TABLE public.tenant_memberships TO pos_neon_auth;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_sessions TO pos_neon_auth;
GRANT INSERT ON TABLE public.auth_audit_events TO pos_neon_auth;
GRANT SELECT, INSERT ON TABLE public.platform_owner_authorizations TO pos_neon_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_oauth_transactions TO pos_neon_auth;

CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket_key text PRIMARY KEY,
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count > 0),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > window_started_at)
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_expiry
  ON public.auth_rate_limits(expires_at);

REVOKE ALL PRIVILEGES ON TABLE public.auth_rate_limits FROM PUBLIC, pos_neon_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_rate_limits TO pos_neon_auth;

REVOKE ALL PRIVILEGES ON SEQUENCE public.auth_audit_events_id_seq FROM PUBLIC, pos_neon_app;
GRANT USAGE, SELECT ON SEQUENCE public.auth_audit_events_id_seq TO pos_neon_auth;

-- Auth records that carry tenant_id are still protected by RLS. The auth pool
-- must set app.current_user_id from its already verified user/session before
-- reading memberships or appending that user's audit events.
ALTER TABLE public.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_memberships FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS auth_user_membership_read ON public.tenant_memberships;
CREATE POLICY auth_user_membership_read
  ON public.tenant_memberships
  FOR SELECT TO pos_neon_auth
  USING (user_id::text = NULLIF(current_setting('app.current_user_id', true), ''));

ALTER TABLE public.auth_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_audit_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS auth_user_audit_insert ON public.auth_audit_events;
CREATE POLICY auth_user_audit_insert
  ON public.auth_audit_events
  FOR INSERT TO pos_neon_auth
  WITH CHECK (user_id::text = NULLIF(current_setting('app.current_user_id', true), ''));

COMMIT;

-- REQUIRED OUT-OF-BAND SETUP:
-- 1. Create pos_neon_auth with restricted read_write access to pos_firebase_backup/public.
-- 2. Set a unique high-entropy password and configure AUTH_DATABASE_URL in the server secret manager.
-- 3. Keep DATABASE_URL configured with pos_neon_app, never pos_backup_owner.
-- 4. Verify pos_neon_auth is NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE,
--    NOCREATEDB, NOREPLICATION, NOINHERIT and owns no application table.
-- 5. Verify pos_neon_app cannot access auth tables and pos_neon_auth cannot access business tables.
-- 6. Do not enable either runtime role until the synthetic negative tests pass.

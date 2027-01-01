-- Dedicated least-privilege authentication runtime.
-- Apply only after migrations 006-008 have been reviewed and approved.
-- Set pos_neon_auth password out-of-band; never store it in this repository.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_neon_auth') THEN
    CREATE ROLE pos_neon_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

ALTER ROLE pos_neon_auth NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT CONNECT ON DATABASE pos_firebase_backup TO pos_neon_auth;
GRANT USAGE ON SCHEMA public TO pos_neon_auth;

-- Remove every auth-table privilege from the business runtime role.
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

COMMIT;

-- REQUIRED OUT-OF-BAND SETUP:
-- 1. Set a unique high-entropy password for pos_neon_auth in Neon Console.
-- 2. Configure AUTH_DATABASE_URL with this role in the server secret manager.
-- 3. Keep DATABASE_URL configured with pos_neon_app, never pos_backup_owner.
-- 4. Verify pos_neon_auth is NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE,
--    NOINHERIT and does not own any application table.
-- 5. Verify pos_neon_app cannot SELECT/INSERT/UPDATE/DELETE auth tables.
-- 6. Verify pos_neon_auth cannot access tenant business tables.
-- 7. Do not enable either runtime role until the negative tests pass.

-- Narrow App Owner-approved tenant owner membership creation.
-- This migration is additive and must be reviewed/applied only after the
-- dedicated Auth role and owner authorization boundary are verified.
BEGIN;

DO $role$
DECLARE role_info record;
BEGIN
  SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    INTO role_info
    FROM pg_roles
   WHERE rolname = 'pos_neon_auth';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pos_neon_auth must exist before migration 013';
  END IF;
  IF role_info.rolsuper OR role_info.rolbypassrls OR role_info.rolcreaterole
     OR role_info.rolcreatedb OR role_info.rolreplication OR NOT role_info.rolcanlogin THEN
    RAISE EXCEPTION 'pos_neon_auth has unsafe role attributes; refuse membership writer grant';
  END IF;
END $role$;

-- The Auth runtime may create only an active owner membership. It receives no
-- UPDATE or DELETE grant, so it cannot alter/revoke existing memberships.
GRANT INSERT ON TABLE public.tenant_memberships TO pos_neon_auth;

ALTER TABLE public.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_memberships FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_platform_owner_membership_insert ON public.tenant_memberships;
CREATE POLICY auth_platform_owner_membership_insert
  ON public.tenant_memberships
  FOR INSERT TO pos_neon_auth
  WITH CHECK (
    role = 'owner'
    AND status = 'active'
    AND approved_at IS NOT NULL
    AND approved_by::text = NULLIF(current_setting('app.current_user_id', true), '')
    AND EXISTS (
      SELECT 1
        FROM public.platform_owner_authorizations owner_auth
       WHERE owner_auth.user_id::text = NULLIF(current_setting('app.current_user_id', true), '')
         AND owner_auth.status = 'active'
    )
  );

COMMIT;

-- Application requirements not replaced by this RLS policy:
-- * Verify the exact live App Owner session and owner ledger row under FOR SHARE.
-- * Resolve target owner user_id from server-side app_users, never request input.
-- * Verify Business DB tenants.owner_user_id equals that target user_id.
-- * Commit the Business tenant/subscription transaction before this Auth insert.
-- * Insert exactly one (tenant_id,user_id) membership; unique constraint is the
--   final duplicate guard. Never update or delete an existing membership here.
-- * Do not expose this credential or endpoint to browser clients.

-- Permit only an actively authorized App Owner transaction to check
-- whether a target user already has a conflicting active tenant membership.
-- The policy is needed by the App Owner onboarding resolver; ordinary auth
-- requests retain the existing self-only membership read policy.
BEGIN;

ALTER TABLE public.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_memberships FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_owner_membership_identity_check
  ON public.tenant_memberships;
CREATE POLICY platform_owner_membership_identity_check
  ON public.tenant_memberships
  FOR SELECT TO pos_neon_auth
  USING (
    EXISTS (
      SELECT 1
        FROM public.platform_owner_authorizations owner_auth
       WHERE owner_auth.user_id::text =
             NULLIF(current_setting('app.current_user_id',true),'')
         AND owner_auth.status='active'
    )
  );

COMMIT;

-- This is a server-only Auth-role read boundary. The App Owner authorization
-- helper must lock the exact active session, user and owner ledger row FOR
-- SHARE before setting app.current_user_id and invoking the owner resolver.
-- The GUC is context, not cryptographic proof; never expose AUTH_DATABASE_URL
-- or this query capability to browser clients.

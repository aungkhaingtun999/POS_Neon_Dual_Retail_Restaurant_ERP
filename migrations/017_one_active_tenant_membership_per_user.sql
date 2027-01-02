-- Enforce the current authentication contract: one active tenant
-- membership per user. The login and authorization paths intentionally reject
-- ambiguous multi-tenant membership until an explicit tenant selector exists.
BEGIN;

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT user_id
      FROM public.tenant_memberships
     WHERE status='active'
     GROUP BY user_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Migration 017 blocked: duplicate active tenant memberships require manual reconciliation';
  END IF;
END $preflight$;

CREATE UNIQUE INDEX IF NOT EXISTS tenant_memberships_one_active_tenant_per_user
  ON public.tenant_memberships (user_id)
  WHERE status='active';

COMMIT;

-- This index is a database-enforced concurrency invariant. It prevents
-- parallel onboarding or membership writers from creating a second active
-- tenant membership after the App Owner identity preflight has completed.

-- Durable, idempotent App Owner tenant-provisioning ledger.
-- Source-only migration: review and apply only in a dedicated synthetic Neon
-- environment after the Auth runtime role has been provisioned and verified.
BEGIN;

CREATE TABLE IF NOT EXISTS public.platform_owner_provisioning_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key uuid NOT NULL UNIQUE,
  payload_hash char(64) NOT NULL
    CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  requested_by uuid NOT NULL
    REFERENCES public.app_users(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'requested'
    CHECK (state IN (
      'requested',
      'business_committed',
      'membership_committed',
      'completed',
      'retryable_failure',
      'terminal_failure',
      'reconciliation_required'
    )),
  tenant_id text
    REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  business_committed_at timestamptz,
  membership_committed_at timestamptz,
  completed_at timestamptz,
  last_error_code text
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- A tenant ID is durable evidence of the Business DB commit, never a
  -- client-provided value. Membership cannot predate that commit.
  CHECK ((tenant_id IS NULL) = (business_committed_at IS NULL)),
  CHECK (membership_committed_at IS NULL OR business_committed_at IS NOT NULL),
  CHECK (completed_at IS NULL OR membership_committed_at IS NOT NULL),
  CHECK (
    (state <> 'business_committed')
    OR (business_committed_at IS NOT NULL AND membership_committed_at IS NULL AND completed_at IS NULL)
  ),
  CHECK (
    (state <> 'membership_committed')
    OR (business_committed_at IS NOT NULL AND membership_committed_at IS NOT NULL AND completed_at IS NULL)
  ),
  CHECK (
    (state <> 'completed')
    OR (business_committed_at IS NOT NULL AND membership_committed_at IS NOT NULL AND completed_at IS NOT NULL)
  ),
  CHECK (
    (state <> 'requested')
    OR (business_committed_at IS NULL AND membership_committed_at IS NULL AND completed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_platform_owner_provisioning_owner_updated
  ON public.platform_owner_provisioning_requests(requested_by,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_platform_owner_provisioning_state_updated
  ON public.platform_owner_provisioning_requests(state,updated_at)
  WHERE state <> 'completed';

REVOKE ALL PRIVILEGES ON TABLE public.platform_owner_provisioning_requests
  FROM PUBLIC, pos_neon_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.platform_owner_provisioning_requests
  TO pos_neon_auth;

ALTER TABLE public.platform_owner_provisioning_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_owner_provisioning_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_owner_provisioning_request_access
  ON public.platform_owner_provisioning_requests;
CREATE POLICY platform_owner_provisioning_request_access
  ON public.platform_owner_provisioning_requests
  FOR ALL TO pos_neon_auth
  USING (
    requested_by::text = NULLIF(current_setting('app.current_user_id', true), '')
    AND EXISTS (
      SELECT 1
        FROM public.platform_owner_authorizations owner_auth
       WHERE owner_auth.user_id = requested_by
         AND owner_auth.status = 'active'
    )
  )
  WITH CHECK (
    requested_by::text = NULLIF(current_setting('app.current_user_id', true), '')
    AND EXISTS (
      SELECT 1
        FROM public.platform_owner_authorizations owner_auth
       WHERE owner_auth.user_id = requested_by
         AND owner_auth.status = 'active'
    )
  );

COMMIT;

-- Required application contract:
-- * Acquire the exact active App Owner session/authorization FOR SHARE first.
-- * Set app.current_user_id from the verified server-side principal.
-- * INSERT a request once; on retry SELECT it FOR UPDATE and compare the
--   immutable payload_hash and requested_by before making any change.
-- * Never accept state, tenant_id, commit timestamps, or payload_hash from a
--   client. Derive all commit markers from successful database commits.
-- * Lock the ledger row before each state transition; never regress evidence.
-- * Business tenant/subscription commit precedes membership commit.
-- * Membership and ledger membership_committed marker must commit atomically
--   in one Auth transaction. Final completion is a separate idempotent update.
-- * Do not delete ledger rows. Retain terminal and reconciliation records.
-- * app.current_user_id is a server-side context marker, not cryptographic
--   proof. This role and route must remain server-only; RLS is defense-in-depth.

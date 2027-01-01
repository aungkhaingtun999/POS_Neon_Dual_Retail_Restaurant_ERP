-- App Owner bootstrap and replay-resistant OAuth transaction records.
-- Additive only. Review and test before applying to Neon.
BEGIN;

CREATE TABLE IF NOT EXISTS public.platform_owner_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES public.app_users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','suspended','revoked')),
  granted_by uuid REFERENCES public.app_users(id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  notes text,
  CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL)
    OR status <> 'revoked'
  )
);

CREATE TABLE IF NOT EXISTS public.auth_oauth_transactions (
  state_hash text PRIMARY KEY,
  nonce_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_auth_oauth_transactions_expiry
  ON public.auth_oauth_transactions(expires_at);

COMMIT;

-- Google OAuth identity + tenant authorization foundation.
-- Additive only. Review and apply through a controlled migration after local tests.
BEGIN;

CREATE TABLE IF NOT EXISTS public.app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  google_sub text NOT NULL UNIQUE,
  email text NOT NULL,
  email_verified boolean NOT NULL DEFAULT false CHECK (email_verified),
  display_name text,
  avatar_url text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_app_users_email_lower
  ON public.app_users (lower(email));

CREATE TABLE IF NOT EXISTS public.tenant_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL REFERENCES public.tenants(tenant_id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner','manager','cashier','kitchen','viewer')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','revoked')),
  approved_by uuid REFERENCES public.app_users(id) ON DELETE RESTRICT,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,user_id),
  CHECK ((status = 'active' AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR status <> 'active')
);
CREATE INDEX IF NOT EXISTS idx_tenant_memberships_user_status
  ON public.tenant_memberships(user_id,status);
CREATE INDEX IF NOT EXISTS idx_tenant_memberships_tenant_status
  ON public.tenant_memberships(tenant_id,status);

CREATE TABLE IF NOT EXISTS public.auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE RESTRICT,
  session_token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  user_agent_hash text,
  ip_prefix text,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_active
  ON public.auth_sessions(user_id,expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.auth_audit_events (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES public.app_users(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'google_login_succeeded','google_login_rejected','session_created',
    'session_revoked','membership_access_denied','tenant_access_granted',
    'subscription_access_denied','owner_approval_recorded'
  )),
  tenant_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_events_created
  ON public.auth_audit_events(created_at DESC);

COMMIT;

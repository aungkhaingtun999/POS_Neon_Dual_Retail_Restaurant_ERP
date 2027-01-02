-- Dedicated App Owner tenant/subscription provisioning boundary.
-- Source-only: provision pos_neon_provisioner out-of-band, then review/apply
-- this migration only in an isolated synthetic Neon environment.
BEGIN;

DO $role$
DECLARE role_info record;
BEGIN
  SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication,
         rolinherit,rolcanlogin
    INTO role_info
    FROM pg_roles
   WHERE rolname='pos_neon_provisioner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pos_neon_provisioner must be provisioned out-of-band before migration 015';
  END IF;
  IF role_info.rolsuper OR role_info.rolbypassrls OR role_info.rolcreaterole
     OR role_info.rolcreatedb OR role_info.rolreplication OR role_info.rolinherit
     OR NOT role_info.rolcanlogin THEN
    RAISE EXCEPTION 'pos_neon_provisioner has unsafe role attributes';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
     WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname='pos_neon_provisioner')
        OR m.roleid=(SELECT oid FROM pg_roles WHERE rolname='pos_neon_provisioner')
  ) THEN
    RAISE EXCEPTION 'pos_neon_provisioner must not have or grant role memberships';
  END IF;
END $role$;

ALTER ROLE pos_neon_provisioner NOINHERIT;
GRANT CONNECT ON DATABASE pos_firebase_backup TO pos_neon_provisioner;
GRANT USAGE ON SCHEMA public TO pos_neon_provisioner;

-- Remove any broad current/default grants a Neon read_write role may have
-- received. Regrant only the two tables needed for tenant provisioning.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM pos_neon_provisioner;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM pos_neon_provisioner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM pos_neon_provisioner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM pos_neon_provisioner;
GRANT SELECT,INSERT ON TABLE public.tenants,public.subscriptions TO pos_neon_provisioner;

-- Email identity is case-insensitive. Refuse to install the unique index
-- until any legacy case-variant duplicates have been manually reconciled.
DO $email_preflight$
BEGIN
  IF EXISTS (
    SELECT lower(owner_email)
      FROM public.tenants
     WHERE owner_email IS NOT NULL
     GROUP BY lower(owner_email)
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Migration 015 blocked: duplicate tenant owner emails require manual reconciliation';
  END IF;
END $email_preflight$;

-- Prevent parallel provisioning requests from creating duplicate owner emails.
CREATE UNIQUE INDEX IF NOT EXISTS tenants_owner_email_lower_uniq
  ON public.tenants (lower(owner_email));

-- The previous PUBLIC policies trusted caller-set app.role values. Any
-- business-runtime connection could set those values itself. Replace those
-- privileged branches with a dedicated login-role identity check.
DROP POLICY IF EXISTS tenants_select_policy ON public.tenants;
CREATE POLICY tenants_select_policy
  ON public.tenants
  FOR SELECT TO PUBLIC
  USING (
    current_user='pos_neon_provisioner'
    OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')
  );

DROP POLICY IF EXISTS tenants_write_admin_only ON public.tenants;
CREATE POLICY tenants_write_admin_only
  ON public.tenants
  FOR ALL TO pos_neon_provisioner
  USING (current_user='pos_neon_provisioner')
  WITH CHECK (current_user='pos_neon_provisioner');

DROP POLICY IF EXISTS sub_tenant_iso ON public.subscriptions;
CREATE POLICY sub_tenant_iso
  ON public.subscriptions
  FOR SELECT TO PUBLIC
  USING (
    current_user='pos_neon_provisioner'
    OR tenant_id=NULLIF(current_setting('app.tenant_id',true),'')
  );

DROP POLICY IF EXISTS sub_admin_write ON public.subscriptions;
CREATE POLICY sub_admin_write
  ON public.subscriptions
  FOR ALL TO pos_neon_provisioner
  USING (current_user='pos_neon_provisioner')
  WITH CHECK (current_user='pos_neon_provisioner');

COMMIT;

-- Out-of-band setup required before applying:
-- 1. Create a dedicated login role pos_neon_provisioner with NOINHERIT,
--    NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE, NOCREATEDB, NOREPLICATION.
-- 2. Do not grant membership in any other role; do not make it owner of objects.
-- 3. Set a unique high-entropy password and configure PROVISIONING_DATABASE_URL
--    only in the server secret manager. Never expose it to Vite/browser variables.
-- 4. Verify this role can SELECT/INSERT tenants and subscriptions only, and
--    cannot UPDATE/DELETE them or access app_users/tenant_memberships.
-- 5. Verify pos_neon_app cannot read all tenants or write tenants/subscriptions
--    by setting app.role='platform_admin' or 'billing_worker'.
-- 6. The role check in the RLS policy is the authorization boundary; a
--    caller-set app.role GUC is not proof of App Owner authorization.

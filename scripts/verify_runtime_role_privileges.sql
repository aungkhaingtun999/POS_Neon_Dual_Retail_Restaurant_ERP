-- READ-ONLY runtime role privilege audit.
-- Run separately using each runtime credential after approved migrations:
--   psql "$DATABASE_URL" -v expected_role=pos_neon_app -f scripts/verify_runtime_role_privileges.sql
--   psql "$AUTH_DATABASE_URL" -v expected_role=pos_neon_auth -f scripts/verify_runtime_role_privileges.sql
-- This file contains SELECT statements only. It does not create, update, or delete data.
\set ON_ERROR_STOP on

SELECT
  current_database() AS database_name,
  current_user AS connected_role,
  :'expected_role'::text AS expected_role,
  (current_user = :'expected_role') AS role_name_ok,
  r.rolsuper,
  r.rolbypassrls,
  r.rolcreaterole,
  r.rolcreatedb,
  r.rolreplication,
  r.rolinherit,
  r.rolcanlogin,
  has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_public,
  EXISTS (
    SELECT 1 FROM pg_roles member_role
     WHERE member_role.oid <> r.oid
       AND pg_has_role(r.oid, member_role.oid, 'MEMBER')
  ) AS has_any_role_membership,
  EXISTS (
    SELECT 1 FROM pg_tables t
     WHERE t.schemaname = 'public' AND t.tableowner = current_user
  ) AS owns_public_table
FROM pg_roles r
WHERE r.rolname = current_user;

-- Table access must be one-sided: business role has no auth-table privileges;
-- auth role has no business-table privileges.
WITH classified AS (
  SELECT c.oid, c.relname,
         CASE WHEN c.relname IN (
           'app_users','tenant_memberships','auth_sessions','auth_audit_events',
           'platform_owner_authorizations','auth_oauth_transactions','auth_rate_limits'
         ) THEN 'auth' ELSE 'business' END AS table_class
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
), privileges AS (
  SELECT relname, table_class,
         has_table_privilege(current_user, oid, 'SELECT') AS can_select,
         has_table_privilege(current_user, oid, 'INSERT') AS can_insert,
         has_table_privilege(current_user, oid, 'UPDATE') AS can_update,
         has_table_privilege(current_user, oid, 'DELETE') AS can_delete,
         has_table_privilege(current_user, oid, 'TRUNCATE') AS can_truncate,
         has_table_privilege(current_user, oid, 'REFERENCES') AS can_reference,
         has_table_privilege(current_user, oid, 'TRIGGER') AS can_trigger
    FROM classified
)
SELECT relname, table_class, can_select, can_insert, can_update, can_delete,
       can_truncate, can_reference, can_trigger,
       CASE
         WHEN :'expected_role' = 'pos_neon_app' AND table_class = 'auth'
           THEN NOT (can_select OR can_insert OR can_update OR can_delete OR can_truncate OR can_reference OR can_trigger)
         WHEN :'expected_role' = 'pos_neon_auth' AND table_class = 'business'
           THEN NOT (can_select OR can_insert OR can_update OR can_delete OR can_truncate OR can_reference OR can_trigger)
         ELSE true
       END AS isolation_ok
  FROM privileges
 WHERE (:'expected_role' = 'pos_neon_app' AND table_class = 'auth'
     OR :'expected_role' = 'pos_neon_auth' AND table_class = 'business')
 ORDER BY table_class, relname;

-- Sequence access follows the same separation. The auth role may use only
-- auth_audit_events_id_seq; the business role must not use that sequence.
SELECT sequence_name,
       has_sequence_privilege(current_user,
         format('%I.%I', sequence_schema, sequence_name), 'USAGE') AS can_use,
       has_sequence_privilege(current_user,
         format('%I.%I', sequence_schema, sequence_name), 'SELECT') AS can_select,
       has_sequence_privilege(current_user,
         format('%I.%I', sequence_schema, sequence_name), 'UPDATE') AS can_update,
       CASE
         WHEN :'expected_role' = 'pos_neon_app'
           AND sequence_name = 'auth_audit_events_id_seq'
           THEN NOT (
             has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'USAGE')
             OR has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'SELECT')
             OR has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'UPDATE')
           )
         WHEN :'expected_role' = 'pos_neon_auth'
           AND sequence_name <> 'auth_audit_events_id_seq'
           THEN NOT (
             has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'USAGE')
             OR has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'SELECT')
             OR has_sequence_privilege(current_user, format('%I.%I', sequence_schema, sequence_name), 'UPDATE')
           )
         ELSE true
       END AS isolation_ok
  FROM information_schema.sequences
 WHERE sequence_schema = 'public'
 ORDER BY sequence_name;

-- Tenant-owned tables must enforce and FORCE RLS. Auth tables and the global
-- gl_accounts reference table are intentionally outside this tenant-table check.
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced,
       (c.relrowsecurity AND c.relforcerowsecurity) AS tenant_rls_ok
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND c.relkind IN ('r','p')
   AND EXISTS (
     SELECT 1 FROM information_schema.columns col
      WHERE col.table_schema = 'public'
        AND col.table_name = c.relname
        AND col.column_name = 'tenant_id'
   )
 ORDER BY c.relname;

-- Expected role-specific required access.
SELECT
  CASE
    WHEN :'expected_role' = 'pos_neon_app'
      THEN has_table_privilege(current_user, 'public.sales', 'SELECT')
       AND has_table_privilege(current_user, 'public.sales', 'INSERT')
       AND has_table_privilege(current_user, 'public.sales', 'UPDATE')
       AND has_table_privilege(current_user, 'public.sales', 'DELETE')
       AND has_table_privilege(current_user, 'public.gl_accounts', 'SELECT')
       AND NOT has_table_privilege(current_user, 'public.gl_accounts', 'INSERT')
       AND NOT has_table_privilege(current_user, 'public.gl_accounts', 'UPDATE')
       AND NOT has_table_privilege(current_user, 'public.gl_accounts', 'DELETE')
    WHEN :'expected_role' = 'pos_neon_auth'
      THEN has_table_privilege(current_user, 'public.app_users', 'SELECT')
       AND has_table_privilege(current_user, 'public.app_users', 'INSERT')
       AND has_table_privilege(current_user, 'public.app_users', 'UPDATE')
       AND has_table_privilege(current_user, 'public.tenant_memberships', 'SELECT')
       AND has_table_privilege(current_user, 'public.auth_sessions', 'SELECT')
       AND has_table_privilege(current_user, 'public.auth_sessions', 'INSERT')
       AND has_table_privilege(current_user, 'public.auth_sessions', 'UPDATE')
       AND has_table_privilege(current_user, 'public.auth_audit_events', 'INSERT')
       AND has_table_privilege(current_user, 'public.platform_owner_authorizations', 'SELECT')
       AND has_table_privilege(current_user, 'public.platform_owner_authorizations', 'INSERT')
       AND has_table_privilege(current_user, 'public.auth_oauth_transactions', 'SELECT')
       AND has_table_privilege(current_user, 'public.auth_oauth_transactions', 'INSERT')
       AND has_table_privilege(current_user, 'public.auth_oauth_transactions', 'UPDATE')
       AND has_table_privilege(current_user, 'public.auth_rate_limits', 'SELECT')
       AND has_table_privilege(current_user, 'public.auth_rate_limits', 'INSERT')
       AND has_table_privilege(current_user, 'public.auth_rate_limits', 'UPDATE')
    ELSE false
  END AS required_privileges_ok;

# Neon RLS Compatibility Audit

Date: 2027-01-01

## Read-only findings

- 44 public tables were inspected through PostgreSQL catalog metadata.
- 43 tables have row-level security enabled and forced.
- `gl_accounts` has RLS disabled and not forced.
- Existing policies use two different tenant context settings: `app.current_tenant_id` and `app.tenant_id`.
- Several privileged policies also depend on `app.role` values such as `platform_admin`, `billing_worker`, and `tenant_owner`.
- The configured Neon login role `pos_backup_owner` reports `rolbypassrls=true`. It is not a safe application runtime role.

## Blocking security issue

**Do not use `pos_backup_owner` as the Express application's runtime database role.** PostgreSQL roles with BYPASSRLS can bypass row-level security even when table policies are enabled and forced. This is a P0 tenant-isolation blocker.

A separate least-privilege application role must be provisioned with:
- LOGIN enabled;
- NOSUPERUSER;
- NOBYPASSRLS;
- no ownership of tenant tables;
- only required schema/table/sequence/function privileges;
- credentials stored only in the local/server secret manager.

Provisioning that role and rotating the app's `DATABASE_URL` requires a controlled credential setup. No role, grants, passwords, or production data were changed during this audit.

## Code compatibility change

`withTenantTransaction` now sets both `app.current_tenant_id` and `app.tenant_id` transaction-locally, plus a non-privileged default `app.role`. A second helper accepts an explicit server-derived role. This does not neutralize BYPASSRLS and is not a substitute for the restricted database role.

## Remaining work before tenant API rollout

1. Review the RLS-disabled `gl_accounts` table and decide whether it is truly global or requires tenant isolation.
2. Provision a restricted application role and verify `rolbypassrls=false`.
3. Audit all policy expressions and align tenant GUC naming without widening privileged access.
4. Add cross-tenant negative tests using the restricted role.
5. Only then mount business APIs that perform tenant-scoped reads/writes.

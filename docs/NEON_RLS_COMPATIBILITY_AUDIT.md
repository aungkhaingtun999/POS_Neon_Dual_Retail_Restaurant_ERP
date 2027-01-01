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

`withTenantTransaction` sets both `app.current_tenant_id` and `app.tenant_id` transaction-locally and sets `app.role` only to the fixed, non-privileged `tenant_member` value. No generic helper accepts a caller-selected privileged RLS role; privileged workflows require dedicated server-side authorization paths and must not accept role values from request data. This does not neutralize BYPASSRLS and is not a substitute for the restricted database role.

## Remaining work before tenant API rollout

1. Review the RLS-disabled `gl_accounts` table and decide whether it is truly global or requires tenant isolation.
2. Provision a restricted application role and verify `rolbypassrls=false`.
3. Audit all policy expressions and align tenant GUC naming without widening privileged access.
4. Add cross-tenant negative tests using the restricted role.
5. Only then mount business APIs that perform tenant-scoped reads/writes.


## Follow-up catalog and application review — 2027-01-01

### gl_accounts decision

A read-only Neon catalog inspection of `public.gl_accounts` confirmed these columns: `account_code` (primary key), `account_name`, `category`, `normal_balance`, and `is_active`. It has no `tenant_id` column and no tenant foreign key. Its structure is consistent with a shared/global chart-of-accounts reference table, not a tenant-owned ledger. journal_lines.account_code references gl_accounts.account_code, while journal_lines separately carries store_id. RLS being disabled is therefore appropriate for read access to this global reference data.

The runtime role must not mutate this shared chart. Migration 008 now explicitly revokes INSERT/UPDATE/DELETE from `pos_neon_app` and grants SELECT only. This migration remains unapplied.

### Auth and role audit findings

- Migrations 006–007 create `app_users`, `tenant_memberships`, `auth_sessions`, `auth_audit_events`, `platform_owner_authorizations`, and `auth_oauth_transactions` without enabling RLS.
- Migration 008 grants DML on all existing public tables to the runtime role. Although the role is designed with NOBYPASSRLS, the auth tables above would remain outside tenant RLS. They are currently accessed only by server-side code, but this is broader than an ideal least-privilege boundary and needs a dedicated auth-role / narrowly scoped server-access design before production.
- `withTenantTransaction` sets `app.role` only to the fixed `tenant_member` value. The unused generic `withAuthorizedTenantTransaction` helper was removed so application callers cannot pass a privileged role into a shared tenant transaction helper. Privileged RLS policies require narrowly scoped, explicitly authorized service paths.
- Google token verification uses Google's `verifyIdToken` with the configured audience; the callback also checks the state cookie, single-use state transaction, nonce hash, and `email_verified`.
- Session cookies are HttpOnly, SameSite=Lax, and Secure in production. Session expiry and revocation are checked on protected requests.
- Explicit Origin-based CSRF validation and login/OAuth rate limiting are not present in the current server middleware. SameSite=Lax is defense-in-depth, not a substitute for the full policy.
- Cross-tenant negative tests using `pos_neon_app` cannot be run until migration 008 is applied through the approved process and the restricted runtime credential is provisioned out-of-band.

### Release blockers

1. Do not use `pos_backup_owner` in Express; it has BYPASSRLS.
2. Do not enable business APIs against production until `pos_neon_app` is provisioned and its role flags, table grants, and cross-tenant read/write behavior are verified.
3. Review the broad auth-table grants and add explicit CSRF and rate limiting before production.
4. Keep migrations 006–009 unapplied until reviewed and explicitly authorized.


## Dedicated authentication runtime isolation — 2027-01-01 continuation

- Added a separate AUTH_DATABASE_URL pool. Authentication routes and session/membership middleware use this pool; there is deliberately no fallback to DATABASE_URL.
- Migration 008 now excludes app_users, tenant_memberships, auth_sessions, auth_audit_events, platform_owner_authorizations, auth_oauth_transactions, and auth_rate_limits from pos_neon_app table grants. It also excludes the auth audit sequence.
- Migration 010 creates pos_neon_auth with NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE and NOINHERIT; it revokes auth-table privileges from pos_neon_app and grants only the operations currently needed by the auth server.
- OAuth start and callback now use an atomic PostgreSQL fixed-window limiter with HMAC-obscured client identifiers. The shared DB counter works across application instances; AUTH_RATE_LIMIT_HMAC_KEY must be configured out-of-band.
- Unsafe API methods require an exact Origin match against APP_ORIGIN. Production startup fails closed if APP_ORIGIN is missing.
- Production startup now verifies both connected database roles, role flags, absence of public table ownership, and expected/forbidden table SELECT privileges before listening.
- Migrations 006–010 remain unapplied. AUTH_DATABASE_URL and AUTH_RATE_LIMIT_HMAC_KEY have not been provisioned. Live role/grant negative tests are still required before either runtime identity is enabled.
- TRUST_PROXY_HOPS must match the actual trusted reverse-proxy topology; incorrect values can weaken IP-based rate limiting.


### Additional runtime privilege assertions

Production startup now checks not only SELECT but also INSERT, UPDATE and DELETE denial on the other runtime's protected table. It also checks the auth audit sequence: the business role must not have USAGE, while the auth role must have it. These checks are startup guards; live verification remains pending until migration 010 and both credentials are provisioned.


- Production boot now validates APP_ORIGIN as a syntactically valid exact HTTP(S) origin before listening; missing or path-bearing values fail startup.
- auth_rate_limits has an expiry index. Periodic deletion of expired rate-limit rows is still an operational maintenance item and should be scheduled after migration 010 is applied.


### Final runtime authorization hardening — 2027-01-01

- Tenant middleware now rejects any active membership whose role is not one of the five supported tenant roles before granting even read-only tenant access. The role validator has unit tests for supported, unknown, missing, and malformed values.
- Removed the unused generic tenant transaction helper that accepted privileged `app.role` values. The shared tenant transaction helper continues to set only the fixed non-privileged `tenant_member` context.
- Runtime startup verification and the read-only privilege audit now flag any executable SECURITY DEFINER function in the public schema. Such functions require explicit review before either runtime identity can be enabled.
- These are code-level and CI checks only. They do not replace the pending live Neon role, function privilege, RLS, and cross-tenant negative tests after approved migrations and out-of-band credentials are provisioned.

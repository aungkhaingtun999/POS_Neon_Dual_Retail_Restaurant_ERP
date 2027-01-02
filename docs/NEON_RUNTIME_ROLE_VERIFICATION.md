# Neon Runtime Role Verification

**Status:** Prepared; not executed against Neon.  
**Scope:** Staging/pre-production verification only. Production remains out of scope.

## Purpose

Verify that the Express business pool and authentication pool use separate, non-privileged Neon PostgreSQL identities. The verification is intentionally split into a read-only catalog audit and a separate synthetic-data negative-test plan.

## Preconditions

Do not run either check until migrations 006, 007, 008 and 010 have been reviewed and explicitly approved for the target database. Migration 009 is additive to the sales schema and is not required for role separation itself, but it is required for the new warehouse identity workflow. No migration is applied by this document.

Before testing:
- Create `pos_neon_app` and `pos_neon_auth` through Neon Console / Neon role API as restricted `read_write` roles scoped to `pos_firebase_backup` and `public`; do not use the admin role option.
- Set unique passwords out-of-band and configure `DATABASE_URL` for `pos_neon_app` and `AUTH_DATABASE_URL` for `pos_neon_auth` only in the server secret manager.
- Migrations 008 and 010 validate the Neon-managed role flags, set `NOINHERIT`, and revoke the role API's broad current/default grants before applying explicit least-privilege grants. They deliberately do not attempt to create roles or change SUPERUSER/BYPASSRLS attributes through SQL.
- Never use `pos_backup_owner` for Express.
- Use a non-production/staging database and synthetic tenant records only.
- Keep the credentials separate; do not paste them into chat, source code, CI logs, or this repository.

## Read-only catalog audit

The companion file `scripts/verify_runtime_role_privileges.sql` contains SELECT statements only. It reports:
- Connected role identity and unsafe role flags.
- Public schema CREATE privilege, table ownership, and inherited role membership.
- Auth/business table privilege separation.
- Sequence privilege separation.
- RLS enabled and FORCE RLS state on tenant-owned tables.
- Required role-specific access, including read-only access to global `gl_accounts` for the business role.

Run it separately for each credential only after the preconditions are met:

```bash
psql "$DATABASE_URL" -v expected_role=pos_neon_app -f scripts/verify_runtime_role_privileges.sql
psql "$AUTH_DATABASE_URL" -v expected_role=pos_neon_auth -f scripts/verify_runtime_role_privileges.sql
```

Expected results:
- Role identity matches the supplied expected role.
- `rolsuper`, `rolbypassrls`, `rolcreaterole`, `rolcreatedb`, `rolreplication`, and `rolinherit` are false; `rolcanlogin` is true.
- No public table ownership, no public schema CREATE privilege, and no membership in another role.
- `pos_neon_app` has no privilege on auth tables or the auth audit sequence.
- `pos_neon_auth` has no privilege on business tables or business sequences.
- Every tenant-owned table reports both RLS enabled and FORCE RLS.
- `tenant_memberships` SELECT is scoped by `app.current_user_id`; `auth_audit_events` INSERT is scoped to the same verified-user context. Auth code must set this transaction-local GUC only after validating the session/user.
- The required privilege check returns true for the role under test.

Review any unexpected output before proceeding. A false result is a stop condition, not a warning to ignore.

## Synthetic tenant isolation negative tests

These are separate integration tests and are **not** part of the read-only catalog script. They require two synthetic tenants (A and B), one synthetic user with an approved active membership in each test tenant where needed, and synthetic products/stock only. Never use real customer sales, tenant records, or payment information.

| Test | Connection / context | Expected result |
|---|---|---|
| Business role without tenant GUC | `pos_neon_app`; no tenant context | Tenant-scoped SELECT returns zero rows; no cross-tenant data is visible. |
| Tenant A read scope | `pos_neon_app`; transaction-local GUC set to A | Tenant A rows are visible; explicit query for tenant B returns zero rows. |
| Tenant A cross-tenant write | `pos_neon_app`; GUC set to A; attempt synthetic row with tenant_id B | RLS rejects the write. Roll back the transaction. |
| Tenant context cleanup | Reuse the same pooled connection after the prior transaction | No tenant GUC remains set from the previous transaction. |
| Business-to-auth boundary | `pos_neon_app` | SELECT/INSERT/UPDATE/DELETE against each auth table is denied. |
| Auth-to-business boundary | `pos_neon_auth` | SELECT/INSERT/UPDATE/DELETE against representative tenant tables is denied. |
| Auth membership lookup | `pos_neon_auth` | Can read only the auth membership fields needed by middleware; cannot read business records. |
| Revoked session | Auth middleware with a synthetic revoked session | Request is rejected with 401. |
| Suspended membership / tenant | Synthetic user or tenant status changed in a controlled test fixture | Tenant access is rejected. |
| Expired entitlement | Synthetic expired paid/trial/grace fixture | Tenant access is rejected. |

For tests that temporarily create a synthetic row, use a transaction and roll it back. Do not execute test writes on a shared or production database. Confirm the test fixture cleanup and row counts before ending the test session.

## Expired authentication record cleanup

The application opportunistically performs bounded cleanup every 100 successful rate-limit checks per server process. Each cleanup batch removes at most 500 expired rate-limit rows and 500 OAuth transaction rows. OAuth state records are retained for at least one day after expiry to support short-term diagnosis while preventing indefinite accumulation.

Cleanup is best-effort: database cleanup errors do not change the rate-limit decision or block a login request. The auth runtime role therefore needs DELETE on only `auth_rate_limits` and `auth_oauth_transactions`; it receives no DELETE access to users, memberships, sessions, owner authorization, or audit records.

This cleanup is not active in Neon until migration 010 is explicitly approved and applied. No scheduled job or migration is created by this document.

## RLS test caveat

The current application uses transaction-local `app.current_tenant_id` and legacy `app.tenant_id` settings. The business role must remain NOBYPASSRLS and must not own tenant tables. The fixed `app.role` value must not be derived from a tenant membership role. A passing unit test cannot replace the database-level negative tests above.

## Completion criteria

Do not call runtime role isolation complete until all of the following are true:
1. Both read-only catalog audits show the expected role flags and privilege boundaries.
2. All tenant-owned tables report RLS enabled and FORCE RLS.
3. Synthetic cross-tenant reads and writes are blocked.
4. Auth/business table access is denied across the role boundary.
5. Session revocation and subscription/tenant lifecycle negative tests pass.
6. Results are captured against the exact tested migration and code revisions.

No production deployment, PR merge, or migration execution is authorized by this verification plan.

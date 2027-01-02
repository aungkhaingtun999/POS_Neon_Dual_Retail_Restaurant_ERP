# Synthetic Neon Runtime Role and RLS Integration Tests

These tests are deliberately opt-in. The normal CI suite skips the live-database test.

## Safety requirements

- Use only a dedicated Neon **staging/test branch** containing synthetic tenant and product fixtures.
- Never point these variables at production or at a database containing real customer data.
- Do not reuse the application's `DATABASE_URL` or `AUTH_DATABASE_URL`; use separate test connection strings.
- Do not paste credentials into source control, CI logs, chat, or documentation.
- The test uses the restricted runtime roles and rolls back its cross-tenant insert probe.
- The test does not create tenants/products or apply migrations. Prepare synthetic fixtures separately after explicit approval.
- The test refuses to run when `NODE_ENV=production`.

## Required environment

Set these variables only in the isolated synthetic test environment:

```sh
NEON_RLS_INTEGRATION_TEST=1
NODE_ENV=test
TEST_DATABASE_URL=<restricted pos_neon_app connection to the synthetic staging branch>
TEST_AUTH_DATABASE_URL=<restricted pos_neon_auth connection to the same synthetic staging branch>
TEST_DATABASE_NAME=pos_firebase_backup
TEST_TENANT_A_ID=<synthetic tenant A ID>
TEST_TENANT_B_ID=<synthetic tenant B ID>
TEST_PRODUCT_A_ID=<synthetic product A ID owned by tenant A>
TEST_PRODUCT_B_ID=<synthetic product B ID owned by tenant B>
```

The two tenant IDs and two product IDs must be distinct. Both synthetic tenants and their products must already exist. The optional auth user/session must already exist, be active and unexpired, and belong only to synthetic test data. Its token hash must be a 64-character SHA-256 hex value; never provide the raw session token. The test checks the connected database name and exact runtime role names before running the RLS probes.

## Run

```sh
npm test
```

Without `NEON_RLS_INTEGRATION_TEST=1`, the live database test is skipped. The normal TypeScript, unit-test, and build checks remain safe to run without Neon credentials.

## Coverage

- Exact runtime role identity and restricted role attributes.
- Auth/business table privilege separation.
- RLS default-deny with no tenant context.
- Tenant A and tenant B positive/negative visibility checks.
- Cross-tenant INSERT rejection.
- RLS enabled and forced on every tenant-owned table.
- No executable public SECURITY DEFINER functions for either runtime role.
- Read-only business access to the global chart of accounts.
- Transaction-local tenant context cleanup.
- When the optional auth fixture variables are supplied, a second Auth connection attempts to revoke the same synthetic session while a protected transaction holds its row with `FOR SHARE`; the test requires PostgreSQL lock-timeout `55P03` and rolls back the attempted update.
- Business and Auth test pools allow two simultaneous connections so lock/concurrency tests cannot deadlock waiting for a pool slot.

A passing CI run with the test skipped is **not** evidence that live Neon RLS integration passed.

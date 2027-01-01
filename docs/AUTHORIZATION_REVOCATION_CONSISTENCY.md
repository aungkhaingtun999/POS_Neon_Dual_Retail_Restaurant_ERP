# Authorization Revocation Consistency — Design Audit

**Status:** Open security design item; no mitigation is claimed as implemented.
**Scope:** Google OAuth sessions, tenant membership, tenant lifecycle/subscription, and tenant-scoped retail/restaurant transactions.

## Current request path

1. `requireSession` validates and touches the opaque session in the Auth database using one atomic UPDATE statement. Session revocation that wins the session-row lock is respected by this statement.
2. `requireTenantAccess` reads the user's active `tenant_memberships` row from the Auth database.
3. It then opens a separate Business database transaction with transaction-local tenant GUCs and reads tenant lifecycle/subscription state.
4. Retail and restaurant handlers subsequently open their own Business database transactions. Those transactions receive a tenant ID from middleware, but do not revalidate the Auth database session or membership.

## Confirmed consistency gap

Auth and Business use separate PostgreSQL connections and separate transactions. A membership or user/session authorization change can commit in Auth after middleware has read the authorization but before (or during) a later Business transaction. The Business transaction cannot observe that Auth commit through its local PostgreSQL transaction.

A repeated membership SELECT in middleware would only move the race window; it would not close it. A check before a business transaction also does not guarantee that a revocation cannot commit after the check and before the business transaction commits.

The same general issue applies to tenant suspension/deletion or subscription entitlement changes when these are checked before a later business transaction.

## Current scope and limitations

- The application currently has no tenant-membership administration/revocation route in the registered Express routers.
- The OAuth callback reads active memberships and creates sessions; it does not create, approve, suspend, or revoke tenant memberships.
- Logout revokes the current Auth session. The atomic session validation statement prevents a stale pre-read from bypassing a logout that wins the session-row update race.
- Administrative or out-of-band database changes can still occur independently of a running Business transaction.
- No Neon database integration test has been run for this cross-database concurrency scenario.
- Do not describe this as strict immediate revocation or as solved.

## Design requirements before implementation

Any future solution must define and test the exact security contract:

1. **Revocation acknowledgement:** after a membership/session revocation operation reports success, what in-flight business operations may still commit?
2. **Ordering:** a transaction that acquired authorization before revocation must either be allowed to finish under an explicit bounded lease contract, or be prevented from committing after revocation acknowledgement.
3. **All mutation paths:** every membership, user status, session, platform-owner authorization, tenant lifecycle, and entitlement mutation path must participate. A lock/lease is not a guarantee if any writer bypasses it.
4. **Failure handling:** coordinator/database outage must fail closed for new sensitive operations; crashed workers must not leave permanent locks.
5. **Tenant isolation:** no client-provided tenant ID, role, or authorization flag may be trusted. Business RLS continues to use server-set transaction-local tenant context.
6. **Auditing:** record grant/revoke actor, target, effective time, and the revocation consistency outcome without logging credentials or session tokens.

## Candidate approaches to evaluate (not implemented)

- **Bounded authorization leases:** business operations obtain a short-lived, server-issued authorization lease. Revocation acknowledgement waits for outstanding leases to finish or expire. This gives a bounded revocation delay, not instantaneous revocation, and requires a reliable coordinator plus enforcement on every write path.
- **Centralized authorization coordinator:** all sensitive business operations and all authorization mutations serialize through one coordinator with explicit lease/lock semantics. The coordinator must handle crashes and database outages and must not rely on an advisory lock that some writer can bypass.
- **Single-database authorization boundary:** colocate the authoritative membership/session state and business transaction boundary, or introduce a carefully designed database-enforced authorization mechanism, so authorization and business writes can share a transactional serialization boundary. This is a larger architecture change.

A simple cross-database pre-check, a client-side role check, a cached authorization flag, or an advisory lock used by only some code paths is insufficient.

## Verification plan

Before selecting an approach, inventory every authorization mutation path and create synthetic concurrency tests for:

- membership revoke racing with retail checkout;
- session logout/revoke racing with restaurant settlement;
- user suspension racing with an in-flight business write;
- tenant suspension/deletion racing with checkout and order settlement;
- subscription expiry/status change racing with a write;
- worker crash/timeout while holding an authorization lease;
- coordinator/Auth DB unavailable during new sensitive operations.

Tests must use a dedicated synthetic Neon test branch and separate `TEST_DATABASE_URL` / `TEST_AUTH_DATABASE_URL`. Do not use production or real customer data. Do not apply migrations or run database writes without explicit approval.

## Decision

Keep this item open. Do not add a cosmetic middleware recheck and call the race fixed. Select and document a precise revocation contract first, then implement it across every mutation and business-write path with concurrency tests.

## Preferred protocol for the current split-database design (design proposal; not implemented)

The most practical candidate to prototype is a **Business-database transaction advisory lock used as a cross-database serialization barrier**, combined with authoritative Auth-database revalidation and Business-database row locks for tenant entitlement state. This is preferable to a short lease for the current architecture because the business transaction can hold a PostgreSQL transaction-scoped lock until its commit, and a cooperating revocation operation must acquire the same lock before changing Auth state.

### Required ordering for every protected business transaction

1. Begin the Business database transaction.
2. Acquire a transaction-scoped advisory lock derived from the immutable authenticated user ID. The lock key must be namespaced and generated server-side; no browser value may choose it.
3. While holding that lock, revalidate the opaque session and active tenant membership in the Auth database. Verify the expected tenant and role from the returned database row. Do not use a role or tenant claim from the browser.
4. In the same Business transaction, read and lock the tenant entitlement rows (tenant row and the selected current subscription row) with a lock mode that conflicts with lifecycle/entitlement updates. Re-evaluate active/trial/grace rules using PostgreSQL time.
5. Set transaction-local tenant RLS context and execute the business operation.
6. Commit the Business transaction, releasing the advisory and row locks.

The service transaction API must require an authenticated server principal (at minimum user ID and session token hash) as well as the verified tenant ID. A tenant ID alone is no longer sufficient to authorize a transaction. Retail and restaurant service entry points and every nested transaction call must pass this context; direct use of the old tenant-only wrapper must be removed or made unavailable to protected routes.

### Required ordering for authorization revocation

Every app-mediated mutation of a user's authorization must:

1. Acquire the same Business-database advisory lock for the affected immutable user ID.
2. Only after obtaining the lock, perform the Auth-database transaction that revokes/suspends the membership, session, user, or platform-owner authorization.
3. Commit the Auth-database mutation, then release the Business-database lock.

This gives a clear serialization point:
- If a business transaction acquired the lock first, it may finish and commit before the revocation can acquire the lock. The revocation endpoint must not report success until that earlier transaction has released the lock.
- If the revocation acquired the lock first and committed the Auth change, the next business transaction acquires the lock afterward, revalidates Auth state, and is denied.

Tenant suspension/deletion and subscription entitlement changes must update the exact Business-database tenant/subscription rows locked by the business transaction. Their update transaction waits for earlier protected operations to finish; later operations see the new state before proceeding. If an operation needs to update both tenant state and Auth membership, all code paths must use one documented global lock order to avoid deadlocks.

### Critical implementation constraints

- The advisory lock is a coordination primitive, not an authorization check. It only works if **every** relevant mutation and protected business transaction uses the same lock namespace and key derivation.
- Use transaction-scoped locks only; never session-scoped advisory locks. Ensure lock acquisition happens before the authoritative Auth read.
- Logout must be brought into the protocol. It must resolve the session's immutable user ID, acquire the user lock, and then re-read/revoke the session in Auth. A preliminary lookup alone is not authoritative.
- Membership grant/approval/revoke, user suspension, all-session revocation, platform-owner grant/revoke, and tenant lifecycle/subscription changes must be inventoried and routed through the protocol. Any future administrative worker or script must comply.
- Business operations for the same user become serialized. This is a throughput trade-off; measure it under realistic concurrency before adoption. It does not serialize different users unless another shared tenant-level row is being updated.
- A crash or connection loss releases PostgreSQL transaction-scoped locks when the owning transaction ends. Both database transactions must have bounded timeouts and deterministic rollback handling.
- Direct out-of-band Auth database writes can bypass the Business lock. Therefore strict guarantees apply only if database credentials, administrative scripts, and operational procedures prevent bypass or explicitly accept that bypass as an emergency break-glass path. A privileged Neon owner can always bypass application-level coordination.
- The protocol must be tested with two independent database pools and real concurrent transactions on a dedicated synthetic Neon branch. Unit tests that only inspect SQL strings are not sufficient.

### Prototype acceptance tests

- Business transaction obtains user lock first; concurrent membership revoke blocks; checkout commits; revoke then commits and reports success.
- Revoke obtains user lock first and commits; subsequent checkout obtains lock, revalidates Auth state, and is denied without writing.
- Same ordering for logout versus restaurant settlement.
- User suspension and platform-owner revocation follow the same user lock.
- Tenant suspension/subscription expiry update conflicts with the Business transaction's entitlement row lock and is observed by the next operation.
- Auth DB failure after lock acquisition rolls back the Business transaction and releases the lock; no business write commits.
- Business DB failure before/after Auth revalidation rolls back the operation and releases the lock.
- Deadlock/timeout tests verify bounded failure and no partial business writes.

### Decision status

This is the preferred **prototype design**, not an implemented guarantee. Before changing service signatures or migration SQL, verify the advisory-lock privilege model for `pos_neon_app`, confirm all business transaction call sites, design the logout/revocation orchestration, and add deterministic two-pool concurrency tests. Do not apply any migration or run Neon writes without explicit approval.


## Repository call-site inventory (reviewed at branch HEAD 3501c39)

### Business transaction entry points

The current tenant-only `withTenantTransaction(tenantId, work)` helper is called from:

| File | Calls | Operations |
| --- | ---: | --- |
| `src/server/retailCatalogService.ts` | 1 | Retail product listing |
| `src/server/retailCheckoutService.ts` | 1 | Retail checkout |
| `src/server/restaurantService.ts` | 3 | Restaurant order and kitchen workflows |
| `src/server/restaurantSettlementService.ts` | 1 | Restaurant settlement |
| `src/server/restaurantTableService.ts` | 2 | Restaurant table listing and state update |
| `src/server/restaurantRecipeService.ts` | 2 | Recipe save and consumption estimate |
| `src/server/retailRouter.ts` | 1 | Warehouse listing |
| `src/server/restaurantRouter.ts` | 2 | Menu listing and order summary |
| **Total** | **13** | |

All 13 call sites must be migrated or deliberately classified. It is not sufficient to protect checkout and settlement only: reads and state transitions must follow the same authorization contract if the requirement is that revoked members cannot continue using tenant data or workflows.

### Existing authorization mutation inventory

- `src/server/auth/router.ts` creates/updates the OAuth user, may bootstrap a configured platform-owner authorization, reads tenant membership, creates a session, and revokes the current session on logout.
- `src/server/auth/middleware.ts` reads active tenant memberships and checks tenant lifecycle/subscription state.
- No Express tenant-membership grant/approval/suspend/revoke endpoint or App Owner administration endpoint is currently registered.
- The current logout path directly updates `auth_sessions` through the Auth pool. It must be redesigned to participate in the same lock protocol before the protocol can be considered complete.
- Out-of-band database writers, future admin APIs, scheduled workers, and operational scripts are not proven to participate.

### Role and session context blockers

- `AuthenticatedRequest.auth` currently contains user ID, Google subject, email, and platform-owner flag, but not the session token hash. A protected business transaction therefore cannot independently revalidate the exact session without changing the request principal contract.
- `requireTenantRoles` checks the role already loaded by middleware. A transaction-time membership revalidation must also enforce the action's required role; otherwise a role downgrade between middleware and transaction could still authorize a sensitive action.
- Service entry points currently accept a tenant ID, not an authenticated principal. The tenant-only helper is therefore insufficient for the proposed lock-and-revalidate protocol.
- The three router-level direct transaction calls must also receive the authenticated principal; changing service wrappers alone would leave gaps.

### Database privilege and lock-key verification

Migration 008 grants ordinary table privileges to `pos_neon_app` but does not explicitly grant advisory-lock function execution. PostgreSQL built-in function privileges and any project-specific revokes must be verified using the actual restricted runtime role on a dedicated test branch. Do not assume the lock call is available based only on source inspection.

The prototype must use one documented, server-generated, namespaced lock-key derivation for both protected business transactions and all revocation writers. Hash collisions may cause unnecessary serialization but must never produce authorization bypass. Use transaction-scoped advisory locks only, and verify lock behavior with two independent pools.

### Updated implementation decision

Do not start a partial implementation that changes only checkout/settlement or only `withTenantTransaction`. The next safe implementation unit is a coordinated change covering:

1. request principal/session hash propagation;
2. transaction-time membership and action-role revalidation;
3. the full 13-call-site migration;
4. logout and every future/current authorization mutation path;
5. tenant/subscription row-locking and database-time entitlement checks;
6. two-pool concurrency tests and lock privilege verification.

Until all six are covered, the advisory-lock protocol remains a proposal and the race remains open.

## Follow-up source audit at HEAD 6248ee2

The route and service implementations were re-read after the original inventory. The following details must be included in the coordinated migration:

### Action-role policy that must be revalidated inside the transaction

| Route / operation | Required current membership role |
| --- | --- |
| Retail checkout | owner, manager, cashier |
| Restaurant table state update | owner, manager, cashier |
| Restaurant order creation | owner, manager, cashier |
| Kitchen item transition | owner, manager, kitchen |
| Restaurant settlement | owner, manager, cashier |
| Restaurant recipe save | owner, manager |
| Retail products / warehouses read | any known active tenant role |
| Restaurant menu / tables / kitchen queue / order summary / recipe estimate read | any known active tenant role |

These role lists currently live in route middleware. They must become explicit server-side operation policy inputs to the transaction boundary. Do not derive the policy from a client value or from the middleware's earlier role snapshot. Unknown roles remain denied.

### Principal propagation gap is wider than the service layer

All tenant-scoped service functions currently accept a tenant ID as their first argument. The request principal must be propagated through each service boundary, not merely added to the database helper. This includes retail catalog, retail checkout, restaurant order creation, kitchen transition and queue listing, restaurant settlement, restaurant table listing/state update, recipe save and estimate. The router-level warehouse, menu and order-summary transactions also require conversion. Internal helpers that intentionally reuse the caller's transaction, such as recipe ingredient consumption during settlement, must continue receiving the existing transaction client and must not open a second authorization transaction.

### Logout acknowledgement is currently weaker than a revocation guarantee

The current `POST /logout` handler catches Auth database errors, always clears the browser cookie, and returns HTTP 204 even when the session revocation UPDATE failed. This is acceptable as best-effort local sign-out UX, but it cannot be represented as confirmed server-side revocation. The coordinated design must distinguish:
- cookie clearing (always attempted);
- confirmed Auth session revocation (only after the Auth update commits);
- inability to confirm revocation (must not be reported as successful server-side revocation).

The logout redesign must first resolve the session's immutable user ID from the token hash, acquire the namespaced Business transaction lock for that user, then re-read and revoke the exact session in Auth while holding the lock. The preliminary lookup must not itself authorize logout completion. The handler's HTTP response contract and client behavior must be specified before implementation.

### Additional acceptance criteria

- The action-role matrix above is covered by tests for role downgrade between middleware and business transaction.
- Every protected service function rejects a tenant-only call at compile time and at runtime; no default principal or permissive compatibility overload is allowed.
- A nested operation reuses its caller's transaction client and cannot silently fall back to the old tenant-only helper.
- Logout tests distinguish database-confirmed revocation from cookie-only clearing and Auth database failure.
- A business operation cannot commit after a logout response that claims confirmed revocation.
- Read-only tenant data endpoints are included in the same transaction-time session, membership, role-validity, and entitlement checks; their read transaction must not rely solely on middleware state.

### OAuth callback authorization-write ordering requirement

The callback is also an authorization mutation path when a configured Google subject is granted an active `platform_owner_authorizations` row. It currently performs user upsert, optional owner-authorization insert, membership read, session insert, and audit insert inside one Auth-database transaction. It must not be omitted from a future lock protocol.

A naïve change that begins the Auth transaction, locks/updates the user row, and then waits for the Business advisory lock can deadlock with a protected business transaction that already holds that advisory lock and is waiting to revalidate the same Auth user/session. The implementation must not acquire locks in that order.

Before implementation, specify a safe identity-resolution and lock-acquisition algorithm for both existing and first-time Google identities. It must:
- avoid holding Auth row locks or an open Auth transaction while waiting for the Business user lock;
- handle two simultaneous first-time callbacks for the same Google subject without locking different provisional user IDs;
- re-read the canonical user ID and status after acquiring the coordination lock;
- ensure owner-authorization grants and new session creation are committed only under the agreed authorization ordering;
- fail closed if the coordination lock cannot be acquired or the canonical identity changes during resolution.

A preliminary lookup of `app_users.google_sub` is only a locator, never an authorization decision. The unique Google-subject constraint and concurrent callback behavior must be included in deterministic tests.

### Implementation sequencing gate

The current source audit has identified that a complete implementation is not a one-file database-helper change. The work must be delivered in dependency-ordered, reviewable units, but no unit may be described as closing the race until all required paths are integrated:

1. Define a typed internal request principal containing immutable user ID and session-token hash; never serialize or log the hash.
2. Define the exact transaction-time authorization result and denial/error contract, including role policy and database-time entitlement.
3. Implement and test the namespaced transaction-scoped Business lock primitive and verify its EXECUTE privilege under the actual restricted business runtime role.
4. Implement a safe Auth revalidation query and Business tenant/subscription row-lock protocol.
5. Migrate all 13 current transaction entry points and every service signature; remove permissive tenant-ID-only compatibility paths from protected request workflows.
6. Migrate logout and OAuth callback owner bootstrap, then provide a common lock contract for any future membership, user, session, and owner-authorization mutation.
7. Add deterministic two-pool concurrency tests, including simultaneous first-time OAuth callbacks and role downgrade races.
8. Verify the exact feature-branch HEAD with TypeScript, unit tests, build, and explicitly opted-in synthetic Neon integration tests before changing the release status.

If any step remains unimplemented or untested, the security item stays open and the product must not claim strict revocation acknowledgement.



## Implementation checkpoint — typed principal foundation

At feature-branch commit `3c1e26806da6e020131e8eeb5901fe5403d44da8`:

- Added `src/server/auth/authorizationPrincipal.ts` with a readonly internal
  `AuthorizationPrincipal` contract: `userId`, `googleSub`, `email`,
  `isPlatformOwner`, and `sessionTokenHash`.
- `requireSession` retains the hash of the verified session token on the
  internal request principal; `AuthenticatedRequest.auth` now uses the
  shared interface.
- The token hash must never be serialized, exposed to clients, or logged.
- CI for this exact commit completed successfully on push and pull-request
  workflows: TypeScript check, unit tests, and production build all passed.

This completes sequencing item 1 (typed principal foundation) only. It does
**not** implement transaction-time revalidation, advisory locking, coordinated
logout/OAuth mutation ordering, or close the authorization-revocation race.
Those requirements and all remaining acceptance gates above remain open.


## Implementation checkpoint — centralized operation-role policy

At feature-branch commit `f3b73afea7d325447a6ae26ec5d9f6d64c4263dc`:

- Added a server-owned `TENANT_OPERATION_ROLES` matrix covering all 13
  tenant-scoped operations (including the three router-level direct reads).
- Updated the retail checkout and restaurant mutation route guards to consume
  the centralized policy instead of duplicating role arrays.
- Added unit coverage asserting the complete read/write role matrix and the
  separation between cashier and kitchen capabilities.
- Route guards remain an early rejection layer only. They still rely on the
  middleware snapshot and do **not** constitute transaction-time revalidation.
- The service signatures and 13 database transaction call sites are not yet
  migrated to an authenticated principal. The authorization race remains open.

Next implementation gate: introduce a transaction authorization context that
requires both an `AuthorizationPrincipal` and a server-defined
`TenantOperation`; then implement and test the coordination lock and exact
session/membership revalidation before migrating business operations.


## Implementation checkpoint — advisory-lock primitive

At feature-branch commit `aeab9ae30f4859f0335d6fdc79a158872eab009d`:

- Added a deterministic SHA-256-derived, namespaced signed 64-bit key for an
  immutable user ID and a helper that calls
  `pg_catalog.pg_advisory_xact_lock` on the caller's Business transaction.
- Added unit tests for stable key derivation, invalid identities, and the
  transaction-scoped lock SQL call.
- Business runtime startup verification now checks EXECUTE privilege for
  `pg_advisory_xact_lock(bigint)` and fails closed if the privilege is absent.
- This check is source-level only until startup is run against the actual
  restricted `pos_neon_app` role on a dedicated synthetic Neon test branch.
  No Neon connection, SQL, or migration was run for this change.
- The lock primitive is not yet wired into tenant transactions, logout, OAuth,
  or authorization mutation paths. It is not yet a revocation guarantee.

The next unit must add transaction-time Auth-pool revalidation while holding
this Business lock, with explicit action-role and database-time entitlement
checks, then prove the lock ordering with two-pool concurrency tests.


## Implementation checkpoint — transaction-time authorization boundary

At feature-branch commit `76e88d02d698f32333f9a64708e0d9b4314d40a4`:

- Added `withAuthorizedTenantTransaction(principal, tenantId, operation, work)`.
  It takes the per-user Business DB transaction advisory lock first, then
  begins an Auth DB transaction and locks the exact session, active user and
  active tenant membership rows with `FOR SHARE`.
- It rejects missing/revoked/expired sessions, inactive users, inactive or
  mismatched memberships, and roles not allowed by the server-owned operation
  matrix. The exact auth rows remain locked until the protected Business
  transaction commits.
- Tenant lifecycle and latest subscription rows are share-locked in the
  Business transaction. Entitlement is evaluated against PostgreSQL
  `now()`, not the application server clock.
- Migrated all 10 service transaction entry points and all 3 router-level
  direct transaction call sites to require the verified internal principal
  and an explicit operation key. No tenant-ID-only compatibility signature
  remains on those 13 business operations.
- Route error handling preserves the helper's 401/403 authorization status.

Important limits:
- This implementation is a source-level transaction boundary, not proof of
  live Neon behavior. The restricted runtime role's advisory-lock permission,
  two-pool lock ordering, and actual RLS behavior still require the dedicated
  synthetic Neon integration environment.
- Logout and any future membership/user/session authorization writers must be
  audited against the row-lock/advisory-lock protocol. The current logout
  UPDATE is serialized by the session row lock held by protected operations,
  but comprehensive revocation-writer coordination and concurrency tests are
  still pending.
- Do not claim strict revocation completion until deterministic concurrency
  tests cover session logout, membership/role revocation, tenant suspension,
  subscription expiry, and all 13 business operations.
- No Neon SQL or migrations were executed.


The transaction boundary also rejects a user with more than one active tenant
membership, matching the existing single-membership routing rule. A future
membership-creation/revocation path must acquire the same per-user Business
advisory lock before changing membership rows; otherwise a concurrent insert
could race the active-membership count check.

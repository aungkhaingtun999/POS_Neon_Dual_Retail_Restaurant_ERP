# Authorization Boundary — Implementation Status

**Reviewed PR head:** `76b1c630e7e55930b97dc7f99099cc8311632349`
**PR #1:** Open / Draft / not merged
**Database state:** No Neon connection, SQL, RPC, or migration executed during this review.

## Implemented in application source

- All 13 tenant-scoped retail/restaurant transaction entry points require an internal verified principal, tenant ID, and server-owned operation key.
- The principal carries the hash of the exact authenticated session token internally. It must never be returned to clients or logged.
- Each protected operation opens a Business transaction, acquires a namespaced per-user transaction-scoped advisory lock, then opens an Auth transaction.
- It revalidates the exact live session, active user, exact active membership, single-active-membership invariant, and operation-specific role. The session, user, and matching membership rows are held with `FOR SHARE` until protected Business work commits.
- Tenant lifecycle and the currently selected latest subscription row are rechecked and share-locked in the Business transaction. Entitlement is evaluated using PostgreSQL transaction time.
- Business runtime startup verification fails closed if the restricted business role lacks execute privilege for the required advisory-lock function.
- Logout now uses the same per-user Business advisory lock, rechecks the exact live session in the Auth database, commits the Auth revocation while the Business lock is still held, and returns HTTP 503 if server-side revocation cannot be confirmed.
- The application-code parent `833dcedc801318f651977718daffdff692589948` had passing GitHub Actions checks for TypeScript, unit tests, and production build. This documentation-only commit is undergoing its own CI rerun. CI checks are not live Neon integration proof.

## Logout coordination

`revokeSessionWithAuthorizationLock()` first performs a non-authoritative lookup only to discover the immutable user ID. It then acquires the Business advisory lock and re-reads the exact session by token hash and user ID with `FOR UPDATE`. It revokes exactly one active, unexpired session and commits the Auth mutation before releasing the Business lock.

The logout route always attempts to clear the browser cookie. HTTP 204 means the server-side session was revoked or was already absent/revoked. If the coordinated database operation fails, the route returns HTTP 503 and explicitly says that local cookie clearing does not confirm server-side revocation. The helper has unit tests for lock/recheck/commit order, absent sessions, sessions revoked before recheck, and failed revocation.

Commit-order limitation: if Auth COMMIT succeeds but Business COMMIT subsequently reports failure, the session may already be revoked although the caller receives an error. Retrying is safe at the session-revocation level because an already-revoked session returns false, but this outcome still needs an explicit operational contract and telemetry.

## OAuth callback concurrency audit

The callback consumes the single-use OAuth state in a short transaction before calling Google. It then verifies the ID token and nonce outside database transactions, and opens a separate Auth transaction for user upsert, optional configured-owner ledger bootstrap, membership read, session creation, and audit writes.

The callback does not mutate tenant membership. For an existing Google subject, the `INSERT ... ON CONFLICT (google_sub) DO UPDATE` takes the user-row write lock; protected tenant operations hold that same `app_users` row with `FOR SHARE` until their Business transaction commits. Thus those existing-user updates are row-serialized against protected operations. Concurrent first-time callbacks for the same Google subject are also serialized by the unique `google_sub` conflict path. This is a source-level PostgreSQL locking analysis, not a live two-pool concurrency test.

The callback does not need to take the Business advisory lock merely to create a new session: it does not mutate an existing session, membership, tenant, or subscription. A newly created session cannot authorize a business operation until a later protected transaction revalidates it. Any future callback behavior that changes membership, user status, tenant lifecycle, or entitlement must join the appropriate mutation protocol before it is added.

## Remaining race conditions and unproven guarantees

1. **Membership insertion / additional active membership:** the protected query locks the matching membership row and checks that exactly one active membership exists. A concurrent INSERT of a second active membership does not necessarily conflict with that row lock. There is no registered membership administration route today. Any future grant/create worker, route, or script must serialize on the same per-user Business advisory lock before changing active memberships. Until then, the single-active-membership invariant is not protected against an out-of-band or newly introduced concurrent insert.
2. **Membership revoke / downgrade:** there is no registered membership mutation endpoint today. Updates to the matching membership row conflict with the protected transaction's `FOR SHARE` lock, but any future mutation path must also acquire the per-user advisory lock first to establish one consistent ordering with logout and protected operations.
3. **User suspension:** updating the matching `app_users` row conflicts with the protected transaction's `FOR SHARE` lock. A future user-status mutation path must acquire the same per-user advisory lock first; no such registered administration route is currently present.
4. **Tenant lifecycle:** the tenant row is held `FOR SHARE` while protected work runs, so an UPDATE/DELETE of that row waits. All tenant lifecycle mutation paths must preserve this row-lock ordering.
5. **Subscription replacement / insertion:** the currently selected subscription row is held `FOR SHARE`, but inserting a newer subscription row may not conflict with that row lock. A tenant-level serialization mechanism is required for every subscription create/replace path before claiming that entitlement changes are serialized with protected writes.
6. **Out-of-band writers:** privileged database owners, manual SQL, migrations, and scripts can bypass application advisory locks. Application-level guarantees apply only when every relevant writer follows the protocol; privileged bypass must be treated as an explicit break-glass exception.
7. **Commit ambiguity:** protected Business work commits while Auth rows remain share-locked, then the read-only Auth transaction commits. If the Auth COMMIT reports an error after Business COMMIT succeeded, the caller may see an error although the business operation committed. Exactly-once claims require explicit idempotency and uncertain-commit handling.
8. **Live Neon behavior:** restricted-role advisory-lock privilege, cross-pool blocking order, RLS behavior, and actual logout/business concurrency have not been verified on a dedicated synthetic Neon branch.

## Required next gates

- Add deterministic two-pool integration tests for logout versus in-flight business work; membership downgrade/revoke and concurrent additional-membership insertion; user suspension; tenant suspension; subscription update and insertion; and concurrent first-time OAuth callbacks.
- Before implementing any membership or subscription mutation route, define its lock ordering and ensure it uses the same per-user or tenant-level serialization protocol as protected operations.
- Resolve and document the Business-COMMIT/Auth-COMMIT ambiguity, including idempotency behavior for every protected write.
- Run live tests only with the explicit opt-in variables and separate `TEST_DATABASE_URL` / `TEST_AUTH_DATABASE_URL` against a dedicated synthetic Neon test branch. Never use production or customer data.
- Do not execute migrations, SQL, or RPC without explicit approval. Do not deploy production. Keep PR #1 Draft/Open and Main read-only.

## Release statement

The application source and CI checks are progressing, but strict global revocation consistency and live Neon RLS/concurrency behavior are **not yet proven**. Do not describe the authorization boundary as production-ready until the outstanding writer-path audit, deterministic synthetic integration tests, restricted-role checks, and uncertain-commit policy are complete.

## Synthetic concurrency test hardening — latest checkpoint

At commit `76b1c630e7e55930b97dc7f99099cc8311632349`:

- Increased the opt-in integration test Business and Auth pool sizes from one to two connections. The existing advisory-lock test acquires two clients simultaneously; a one-connection pool could otherwise block while waiting for the second client before the first is released.
- Added an opt-in Auth session row-lock test. When a pre-created synthetic active session fixture is supplied, one Auth connection holds the session row with `FOR SHARE`; a second connection attempts the logout-style UPDATE with a short PostgreSQL `lock_timeout`. The test expects SQLSTATE `55P03` and rolls back the attempted UPDATE, leaving the fixture unchanged.
- Documented the optional `TEST_AUTH_USER_ID` and `TEST_AUTH_SESSION_TOKEN_HASH` fixture variables. The raw session token is never required or stored.
- CI passed on the exact commit: push Staging branch checks, PR App checks, and PR Staging branch checks. The opt-in live Neon subtest is skipped in ordinary CI when its dedicated synthetic fixture variables are absent; CI success is not live concurrency proof.

Remaining: the synthetic fixture subtest has not yet been executed against Neon. Membership insertion/revocation, user suspension, tenant lifecycle, subscription replacement/insertion, and concurrent OAuth callback scenarios still need deterministic coverage and writer-path coordination.

## Business write retry-safety audit — restaurant order creation

The route/service audit found that retail checkout and restaurant settlement already use durable idempotency keys, but `POST /api/restaurant/orders` originally generated a fresh order ID on every retry. A client retry after an uncertain Business COMMIT could therefore create a second order attempt or return a uniqueness error rather than the original result.

The existing migration 005 schema already enforces `UNIQUE (tenant_id, order_no)`. The Staging feature branch now uses that existing tenant-scoped order number as the natural idempotency key:

- Acquires a transaction-scoped advisory lock on the verified tenant ID and normalized order number before checking for an existing order.
- If an order exists, compares the immutable request header and complete item payload (including quantity, price, course, station, modifiers and notes).
- Returns the original order ID with `replayed: true` only when the retry payload matches.
- Rejects reuse of the same order number with a different payload.
- Returns HTTP 200 for a replay and HTTP 201 for a newly created order.
- Does not require a schema change or a Neon migration.

Added pure unit tests for matching payloads despite item/object-key order differences, changed header fields, changed quantity/modifiers, and different item sets. These tests do not constitute a live Neon concurrency test; the advisory-lock/unique-constraint behavior still requires the dedicated synthetic Neon integration environment.

The change is on the Staging feature branch only. No Neon SQL, RPC, migration, or production deployment was performed.

## Business COMMIT / Auth cleanup ambiguity — latest correction

The protected tenant transaction no longer commits the read-only Auth transaction after the Business transaction commits. The Auth transaction exists to hold exact session/user/membership `FOR SHARE` locks until the Business COMMIT; after that commit, it is now rolled back solely to release those locks.

- If Auth ROLLBACK succeeds, the Auth client is returned normally to its pool.
- If Auth ROLLBACK cannot be confirmed, the Auth client is destroyed with `release(true)` so PostgreSQL closes the connection and releases its locks.
- A cleanup failure after a successful Business COMMIT is not propagated as an application failure, avoiding a false "operation failed" response for work already committed.
- Unit tests cover normal rollback and forced connection destruction on cleanup failure.

This removes the specific post-Business-COMMIT read-only Auth COMMIT failure mode. It does **not** eliminate ambiguity when the Business COMMIT command itself is sent but its acknowledgement is lost. That case still requires durable idempotency/reconciliation for each write route and, where necessary, explicit "outcome unknown" response semantics. Do not claim exactly-once behavior for routes that have not been audited.

The change is Staging feature-branch only. CI passed on the exact code/test commit `6ea887099d031638e528e277d90b8ce284af2080`: Staging push checks, Staging PR checks, and App checks all passed. The current branch HEAD `30dd48c9b630fffaa91fc0f51729a257fb4272ff` adds documentation only after that verified code commit. No Neon SQL, RPC, migration, or production deployment was performed.

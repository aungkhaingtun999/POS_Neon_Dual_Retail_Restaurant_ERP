# Authorization Boundary — Implementation Status

**Reviewed feature-branch HEAD:** `f0eb2e0ecd08b5749feaeaa9eecb7b5a16b2f41a`  
**PR #1:** Open / Draft / not merged  
**Database state:** No Neon connection, SQL, or migration executed during this review.

## Implemented in application source

- Every one of the 13 tenant-scoped retail/restaurant transaction entry points now requires an internal verified principal, tenant ID, and server-owned operation key.
- The principal includes the hash of the exact authenticated session token. It must never be returned to clients or logged.
- The transaction boundary starts a Business transaction, obtains the namespaced per-user transaction advisory lock, then opens an Auth transaction.
- It revalidates the exact session, active user, exact active membership, single-active-membership invariant, and operation-specific role. Session, user, and matching membership rows are held with `FOR SHARE` until the protected Business transaction commits.
- Tenant lifecycle and the selected latest subscription row are rechecked and share-locked in the Business transaction. Entitlement uses PostgreSQL transaction time.
- Runtime startup verification fails closed if the Business runtime role lacks the required advisory-lock function privilege.
- Unit tests and the exact-HEAD GitHub Actions workflows pass. The opt-in Neon integration suite remains unexecuted.

## Logout audit

The current `POST /logout` route performs a direct Auth-database UPDATE of the session row. Because a protected operation holds that exact session row with `FOR SHARE`, a concurrent logout UPDATE waits until the protected Business transaction commits or rolls back. This gives row-level serialization for that exact session, but logout does not yet use the per-user Business advisory-lock protocol.

Important response-contract limitation: the logout handler catches Auth database failures, still clears the browser cookie, and returns HTTP 204. Therefore HTTP 204 currently confirms a local browser-cookie clear attempt, **not** confirmed server-side session revocation. If the Auth DB is unavailable, the server-side session may remain active until expiry. Do not describe that case as successful revocation.

## OAuth callback audit

The callback upserts the authenticated `app_users` row and creates a new session in an Auth transaction. A protected operation holds the matching user row with `FOR SHARE`, so an update of that existing user row waits for the protected transaction. The callback does not mutate tenant membership.

The callback does not currently acquire the Business advisory lock. Concurrent first-time OAuth callbacks and the exact ordering of user bootstrap / platform-owner authorization need dedicated tests. Do not assume this path has been proven deadlock-free merely from source inspection.

## Remaining race conditions / unproven guarantees

1. **Membership insertion:** the transaction-time query locks the matching membership row, but a future concurrent INSERT of another active membership does not necessarily conflict with that row lock. The active-membership count could therefore race unless every membership grant/create path takes the same per-user Business advisory lock. No membership administration endpoint is currently registered; any future endpoint, worker, or script must follow this protocol.
2. **New subscription insertion:** the transaction locks the tenant row with `FOR SHARE` and the currently selected subscription row with `FOR SHARE`. Updates to those exact rows wait, but a concurrent INSERT of a new subscription row may not conflict with those locks. Every subscription creation/replacement writer needs a documented tenant-level serialization protocol, or the transaction boundary must be strengthened to prevent a newly inserted row becoming the latest entitlement record during an operation.
3. **Logout response:** cookie clearing and confirmed server-side revocation are not distinguished by the current HTTP response.
4. **OAuth concurrency:** no deterministic test yet covers simultaneous first-time callbacks or callback/update ordering.
5. **Out-of-band writers:** privileged database owners and scripts can bypass application advisory locks and row-lock protocols. Any strict guarantee must state this operational limitation.
6. **Commit ambiguity:** protected Business work commits while Auth row locks are still held, then the Auth read-only transaction commits. If the Auth COMMIT reports an error after the Business COMMIT succeeded, the caller may see an error even though the business operation committed. This requires an explicit idempotency / uncertain-commit handling policy before claiming end-to-end exactly-once behavior.
7. **Live Neon behavior:** restricted-role advisory-lock privilege, cross-pool blocking order, RLS behavior, and actual revocation races have not been verified against a dedicated synthetic Neon branch.

## Next verification / implementation gates

- Add deterministic two-pool tests for logout versus an in-flight business transaction, membership downgrade/revoke, user suspension, tenant suspension, subscription update and subscription insertion, and simultaneous OAuth callbacks.
- Define and implement the logout response contract so server revocation failure cannot be mistaken for confirmed revocation.
- Coordinate all membership and subscription writers with the relevant advisory/row-lock protocol before claiming strict revocation consistency.
- Run the opt-in integration suite only on a dedicated synthetic Neon test branch using the documented `TEST_DATABASE_URL` and `TEST_AUTH_DATABASE_URL` variables and synthetic fixtures. Never use production or customer data.
- Do not execute migrations, SQL, or RPC without explicit approval. Do not deploy production. Keep PR #1 Draft/Open and Main read-only.

## Logout coordination implementation checkpoint

At feature-branch commit `f0eb2e0ecd08b5749feaeaa9eecb7b5a16b2f41a`:

- Added `revokeSessionWithAuthorizationLock()`. It performs a non-authoritative lookup only to discover the immutable user ID, acquires the same Business transaction-scoped advisory lock as protected tenant operations, then re-reads and locks the exact live session in the Auth database before revoking it.
- The Auth revocation commits while the Business advisory lock is still held. This prevents a later protected operation from passing its transaction-time session revalidation between the revocation commit and lock release.
- Updated `POST /logout` to always attempt browser-cookie clearing but return HTTP 503 if coordinated server-side revocation cannot be confirmed. HTTP 204 now means the session was revoked or was already absent/revoked.
- Added unit tests for lock/recheck/commit ordering, already-absent sessions, sessions revoked before the authoritative recheck, and failed revocation rollback.

Limits remain:
- This is source and unit-test coverage, not live two-pool Neon concurrency proof.
- The OAuth callback still does not acquire the Business advisory lock.
- Membership insert/revoke and subscription insert/update paths are not fully coordinated or represented by current admin routes.
- Out-of-band privileged database writers can bypass app-level coordination.
- Do not claim strict global revocation consistency until all writer paths and deterministic Neon concurrency cases are covered.

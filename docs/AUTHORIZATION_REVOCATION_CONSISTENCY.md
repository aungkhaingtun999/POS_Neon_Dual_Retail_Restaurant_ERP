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

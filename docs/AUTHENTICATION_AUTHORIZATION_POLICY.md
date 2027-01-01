# Authentication, Authorization and Subscription Policy

## Decision

Use direct Google OAuth 2.0 / OpenID Connect as the primary identity provider. Do not use Firebase Authentication or Firestore. Do not offer email/password registration in the initial release.

## Three independent authorization gates

1. **Google identity** — Google ID token verification uses the configured audience through Google's `verifyIdToken` library. The callback also verifies the OAuth state cookie, a live single-use state transaction, nonce hash, and `email_verified === true`. Google immutable `sub` is the identity key.
2. **Tenant authorization** — A verified identity receives no tenant POS access without an active server-side membership. Membership is read from PostgreSQL; browser-supplied tenant IDs, roles, owner flags, and subscription claims are not trusted. If a user has multiple active tenant memberships, the current middleware denies access until an explicit server-validated tenant selection flow exists.
3. **Subscription entitlement** — Protected tenant APIs re-check tenant lifecycle and current subscription/trial/grace dates server-side. Suspended, deleted, expired, unpaid, or otherwise unentitled tenants are denied.

## Current implementation status

- OAuth start/callback, state cookie, hashed single-use state transaction, nonce verification, Google ID-token verification, and verified-email check are implemented in `src/server/auth/router.ts`.
- Opaque 256-bit application sessions are issued; only SHA-256 token hashes are stored. Session cookies are HttpOnly, SameSite=Lax, and Secure in production.
- `requireSession` checks user status, session expiry, and revocation on protected requests.
- `requireTenantAccess` resolves the active membership from the verified user, then checks tenant lifecycle and subscription/trial/grace entitlement inside a tenant transaction.
- Logout revokes the session server-side.
- These code paths have unit coverage for token generation, token hashing, cookie flags, and cookie clearing. They do not yet have end-to-end OAuth, live database, or cross-tenant integration coverage.

## App Owner bootstrap and administration

- The initial App Owner is identified only by an explicitly configured immutable Google `sub` in the server environment (`PLATFORM_OWNER_GOOGLE_SUBS`).
- The OAuth callback can create the initial App Owner authorization ledger entry for a configured subject after Google token verification.
- The App Owner administration UI/API for later grants, suspensions, and revocations is not implemented. Do not treat tenant membership as App Owner authority.
- No configured OAuth credentials or owner subject values are committed to the repository. End-to-end login and owner bootstrap remain unverified.

## Session and request protections

- Session token: opaque random token; only its hash is stored.
- Cookie: HttpOnly, host-only, SameSite=Lax; Secure in production.
- Expiry and revocation are checked server-side.
- State-changing API methods now require an exact Origin match against `APP_ORIGIN`; production startup fails closed if the configured origin is missing or malformed.
- OAuth start and callback use shared PostgreSQL fixed-window rate limits. Client addresses are persisted only as HMAC-derived identifiers; the HMAC key and trusted proxy hop count must be configured out-of-band.
- Never log OAuth tokens, cookies, secrets, or full IP addresses.

## Tenant isolation and database role

- Tenant identity is derived from the verified session and active membership, never from client input.
- `withTenantTransaction` sets `app.current_tenant_id` and legacy `app.tenant_id` transaction-locally. It deliberately sets `app.role` to the fixed non-privileged `tenant_member` value; a tenant membership role must never be copied into a privileged RLS GUC. The unused generic helper that accepted `tenant_owner` or `platform_admin` as a role argument has been removed. Privileged RLS operations must use dedicated server-side authorization paths.
- HTTP action authorization separately enforces the verified membership role: owner/manager can maintain recipes and perform business operations; cashier can perform checkout, table-state, order and settlement actions; kitchen can transition KDS items; viewer is read-only. Unknown roles fail closed. Read endpoints remain available to authenticated, entitled members.
- The Express runtime must use a NOSUPERUSER / NOBYPASSRLS / non-owner role. The existing `pos_backup_owner` role has BYPASSRLS and must never be used by Express.
- Migration 008 provisions `pos_neon_app`, but migrations 006–009 are not applied and the restricted runtime credential has not been configured or verified.
- Auth tables created by migrations 006–007 do not currently have RLS, so they are isolated through a separate server-only `pos_neon_auth` identity. Migration 008 excludes all auth tables and the auth audit sequence from `pos_neon_app` grants; migration 010 grants the auth role only the operations used by the server.
- Cross-tenant negative tests using the restricted runtime role remain outstanding.

## Subscription gate

The current middleware permits only active paid subscriptions within their current period, active trial windows, or active grace windows. No client-side trial creation route is provided. Policy values and grace duration still require business-owner review and end-to-end verification.


## Authorization revocation consistency — open security item

The current Express routers do not expose tenant-membership grant, approval, suspension, or revocation administration endpoints. The OAuth callback only reads existing active memberships; it does not mutate membership state. App Owner administration endpoints are also not implemented.

This does **not** eliminate the cross-database authorization race. A membership/session authorization may change in the Auth database after middleware validates it and before a later Business database transaction commits. Rechecking in middleware alone cannot close that interval. Tenant lifecycle and subscription checks are also currently performed before the later route-specific business transaction.

See [Authorization Revocation Consistency](./AUTHORIZATION_REVOCATION_CONSISTENCY.md) for the documented gap, candidate architectures, required concurrency contract, and synthetic test plan. Until an architecture is implemented and concurrency-tested across every relevant mutation path, do not claim strict immediate revocation or race-free authorization.

## Release status

Google OAuth and tenant middleware are implemented in code but are not yet production-ready. Do not claim end-to-end Google Login, App Owner administration, OAuth CSRF/rate limiting, RLS isolation, or subscription security as fully verified until the outstanding configuration and integration tests pass.

## Separate authentication database identity

- Business operations use DATABASE_URL with pos_neon_app.
- OAuth, auth sessions, App Owner authorization, and membership lookup use AUTH_DATABASE_URL with pos_neon_auth. The auth pool never falls back to DATABASE_URL.
- pos_neon_app must have no privileges on authentication tables. pos_neon_auth receives only the table operations needed by the authentication code and no business-table access.
- Production startup verifies the connected role names, NOSUPERUSER/NOBYPASSRLS/NOCREATEROLE/NOINHERIT flags, no public table ownership, and expected/forbidden SELECT privileges.
- OAuth start/callback use shared PostgreSQL fixed-window rate limits. Client IPs are stored only as HMAC-derived bucket identifiers. Configure AUTH_RATE_LIMIT_HMAC_KEY with a high-entropy secret and TRUST_PROXY_HOPS for the actual proxy chain.
- State-changing API requests require an exact Origin match with APP_ORIGIN. Production startup fails closed when APP_ORIGIN is absent.
- Migration 010 defines the auth role and rate-limit storage but is not applied. The separate credential must be provisioned out-of-band. Unit tests cover the pure role policy, Origin comparison, and rate-limit key behavior; no live role isolation, OAuth, CSRF middleware, or rate-limit database integration test has been completed yet.


## OAuth callback transaction handling

The callback now consumes the single-use state row in a short database transaction and commits before contacting Google's token endpoint. This avoids holding a PostgreSQL row lock during an external network request. Token verification is followed by a separate transaction for user/membership/owner/session writes. Database connection failures return a controlled service-unavailable response.


## Tenant action authorization

The active membership role is checked on each protected business action after session and subscription validation. The current route policy is:

| Action | Allowed tenant roles |
| --- | --- |
| Retail checkout | owner, manager, cashier |
| Restaurant table-state changes | owner, manager, cashier |
| Restaurant order creation and settlement | owner, manager, cashier |
| Kitchen item status transitions | owner, manager, kitchen |
| Recipe create/update | owner, manager |
| Existing read endpoints | all active tenant roles |

The `app.role` RLS context remains a fixed non-privileged value and is not set from the membership role. This prevents a client or membership record from implicitly granting privileged RLS policy context. Role middleware rejects missing and unknown role values. The role policy has unit tests; HTTP route-level tests and end-to-end authorization tests remain to be added.

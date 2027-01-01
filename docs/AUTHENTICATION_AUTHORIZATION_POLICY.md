# Authentication, Authorization and Subscription Policy

## Decision

Use direct Google OAuth 2.0 / OpenID Connect as the primary identity provider. Do not use Firebase Authentication or Firestore in this edition. Do not offer email/password registration in the initial release.

## Three independent gates

1. **Identity** — Backend validates Google's ID token: signature, issuer, audience (configured client ID), expiry, nonce/state flow, and `email_verified === true`. Use Google's immutable `sub` as the identity key. Email is a contact/notification attribute, not the primary identity.
2. **Authorization** — A verified identity receives no POS access by default. Backend resolves an active tenant membership and role from PostgreSQL. New membership and tenant creation remain pending until App Owner approval. Never trust tenant_id, role, owner flags, or subscription claims supplied by the browser.
3. **Subscription** — After identity and membership pass, backend checks tenant status, subscription status, plan, period end, trial/grace rules, and feature entitlements. Expired, suspended, deleted, or unapproved tenants are denied server-side.

## App Owner bootstrap

- The first App Owner must be identified by an explicitly configured, immutable Google `sub` value in the server environment (for example, `PLATFORM_OWNER_GOOGLE_SUBS`), not by an email address, browser flag, or self-service signup.
- A matching Google identity may receive the App Owner authorization only through a controlled server-side bootstrap procedure after Google token validation. The bootstrap must be auditable and must never grant tenant membership automatically.
- All later App Owner grants, suspensions, and revocations must be performed by an already-authorized App Owner through an audited server-side operation.
- If no bootstrap subject is configured, no user is an App Owner. Do not silently promote the first person who logs in.
- Migration `007_platform_owner_oauth_bootstrap.sql` adds the App Owner authorization ledger and short-lived, single-use OAuth transaction records. It is not applied automatically.

## Session requirements

- Exchange a validated Google ID token for an opaque random application session.
- Store only a cryptographic hash of the session token in `auth_sessions`.
- Deliver the raw session token only in a Secure, HttpOnly, SameSite=Lax (or stricter) cookie; never localStorage.
- Enforce expiry, revocation, rotation, CSRF protection for state-changing requests, and rate limits.
- Re-check user status, membership, tenant status and subscription on protected requests (or use a short, explicitly bounded authorization cache).
- Never log OAuth tokens, cookies, secrets, or full IP addresses.

## Tenant isolation

- Tenant context must be derived from the verified session and active membership, never from a client-supplied tenant ID.
- All tenant-scoped SQL must run inside a transaction that sets `app.current_tenant_id` locally.
- Keep RLS enabled and forced. The database connection role used by the app must not bypass RLS.
- Membership revocation, tenant suspension/deletion, and session revocation must take effect on the next protected request.

## Subscription gate

Access is granted only when tenant status and subscription policy permit it. Trial and grace periods must be explicit server-side rules; no client-created trial/license records. Subscription status and entitlements must be read from PostgreSQL.

## Initial schema foundation

Migration `006_google_oauth_identity_authorization.sql` introduces:
- `app_users`: immutable Google subject mapping and verified email.
- `tenant_memberships`: pending/active role grants with approver audit fields.
- `auth_sessions`: hashed opaque sessions with expiry and revocation.
- `auth_audit_events`: security event trail without secrets.

This migration is additive and is not automatically applied to Neon. Review and test it before execution.

## Explicitly not implemented yet

Google OAuth callback, token verification, cookie session issuance, App Owner approval UI/API, subscription gate middleware, and login UI. Do not claim Google Login is working until these are implemented and tested end-to-end.

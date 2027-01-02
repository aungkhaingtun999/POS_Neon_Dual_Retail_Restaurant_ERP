# Tenant Provisioning Security Boundary — Implementation & Release Gate

**Status:** Application implementation is present on the feature branch. Database migrations and role setup remain source-only and are NOT applied. Live tenant provisioning is blocked until the isolated-branch security preflight and explicit database-change approval.
**Scope:** Standalone POS Neon ERP, App Owner-approved creation of a new tenant and its initial subscription.
**Target branch:** `feat/complete-firebase-domain-migration-20270102`
**Database:** Isolated Neon branch `local-run-neon-integration-20270102` only for later synthetic verification.

## 1. Current implementation state

The application has Google OAuth identity verification, an App Owner authorization ledger, tenant membership reads, tenant entitlement checks, tenant-scoped Retail/Restaurant/Purchasing routers, and a source-wired App Owner provisioning API at `POST /api/platform-owner/tenants/provision`. The React application now displays an App Owner-only Tenant Onboarding & Approval panel when `/api/auth/me` confirms `platformOwner: true`.

The existing authorization policy has three independent gates:
1. Verified Google identity.
2. Active server-side tenant membership.
3. Active tenant lifecycle and subscription entitlement.

The current business runtime uses `pos_neon_app`; authentication uses `pos_neon_auth`. Neither should be promoted to a broad privileged runtime role. The ordinary business RLS context is deliberately fixed to `tenant_member`.

The existing tenant and subscription schema provides:
- `tenants.tenant_id` as the primary key.
- Unique `tenants.owner_email`.
- `subscriptions.tenant_id` referencing `tenants.tenant_id`.
- Unique `subscriptions.idempotency_key`.
- A partial unique index allowing only one non-cancelled current subscription per tenant.

## 2. Security invariants

A future provisioning API must satisfy every item below:

- Require a live authenticated session and revalidate an active `platform_owner_authorizations` row server-side for the exact immutable user ID.
- Do not trust browser-supplied `isPlatformOwner`, tenant IDs, owner user IDs, subscription status, price, tier, or role claims.
- Accept only validated business inputs. Resolve the owner user ID and verified email from the authenticated server-side identity record.
- Generate a new tenant ID server-side. Never accept a client-selected tenant ID and never reuse a previous tenant ID.
- Create tenant and initial subscription atomically within one Business DB transaction.
- Use a required idempotency key bound to the authenticated App Owner and a canonical hash of the validated request. Same key + same request replays the original result; same key + different request is rejected.
- Create the initial owner membership in the Auth DB only after the Business transaction succeeds. Because Auth and Business are separate databases, explicitly handle partial completion with a durable provisioning request and retry/reconciliation states. Never claim cross-database atomicity.
- Do not issue a usable tenant session/membership until tenant and subscription creation are confirmed.
- Write audit records for request, approval, completion, failure, and reconciliation without logging tokens, secrets, or raw session cookies.
- Fail closed on missing authorization, role/configuration mismatch, or either database being unavailable.
- Use synthetic users and tenants only for tests. No production deployment or real customer records.

## 3. Database privilege boundary — selected source design, not yet enabled

**Rejected:** setting `app.role='platform_admin'` or `billing_worker` from the ordinary `pos_neon_app` connection. These are caller-controlled transaction settings and cannot safely serve as proof of App Owner authorization.

**Rejected:** granting tenant/subscription DML to `pos_neon_auth`. The Auth credential must not write Business tenant or subscription records.

**Selected for isolated synthetic verification:** a dedicated login-capable `pos_neon_provisioner` identity. Migration 015 grants it SELECT/INSERT only on `tenants` and `subscriptions`, removes the caller-controlled administrative GUC policy paths, and binds privileged RLS policy branches to `current_user='pos_neon_provisioner'`. The application requires a separate `PROVISIONING_DATABASE_URL` and verifies exact role attributes, memberships, object ownership, schema privileges, table privileges, sequence privileges, and executable SECURITY DEFINER functions.

This remains a high-impact credential and must be created out-of-band with a unique high-entropy secret, no role memberships, no elevated attributes, and server-only storage. Migration 015 and the credential are not applied/configured. The role must be tested with negative cross-role/RLS tests before any provisioning write is authorized.

No SECURITY DEFINER function is used or allowed by the current runtime verifier.

## 4. Provisioning state machine

Use a durable, server-generated `provisioning_request_id` and idempotency key. The proposed states are:

- `requested`: authenticated App Owner request accepted and durably recorded.
- `business_committed`: tenant and initial subscription exist and their IDs are recorded.
- `membership_committed`: the initial owner membership is active in Auth DB.
- `completed`: all required steps have been confirmed.
- `retryable_failure`: a transient failure occurred; the same request can resume safely.
- `terminal_failure`: validation or policy failure; no automatic retry.
- `reconciliation_required`: commit outcome is uncertain or the two databases disagree.

The state machine must be monotonic where possible. A retry must inspect durable records and continue from the last confirmed state rather than create a second tenant, subscription, or membership. The exact placement of the provisioning request ledger (Auth DB or a separate coordination store) and its retention policy remain design decisions.

## 5. Implemented API contract (source-wired; database gate remains)

Server-only route:
- `POST /api/platform-owner/tenants/provision`

Required checks:
1. Exact-origin/CSRF middleware.
2. Live session validation.
3. Active App Owner ledger revalidation for the current user.
4. Server-side validation and normalization of business name, business type, currency, region, tier, billing cycle, amount in minor units, and idempotency key.
5. Durable request creation or lookup.
6. Business transaction: create tenant and initial subscription through the approved narrow privilege boundary.
7. Auth transaction: create the initial owner membership with `approved_by` equal to the verified App Owner user ID and server-generated `approved_at`.
8. Mark completed only after both databases confirm their respective commits.
9. Return the new tenant ID and a safe status; never return credentials or authorization internals.

No route should allow an App Owner to submit arbitrary SQL, arbitrary role names, arbitrary status transitions, or a pre-existing tenant ID.

## 6. Required tests before merge

### Unit and route tests
- Missing session, expired/revoked session, suspended user, revoked/suspended App Owner ledger: deny.
- Tenant member without App Owner authorization: deny.
- Browser-forged owner flag or user ID: ignored/denied.
- Invalid business name, currency, tier, cycle, amount, or idempotency key: deny.
- Same idempotency key and same canonical payload: replay original tenant.
- Same idempotency key with changed payload: conflict.
- Different idempotency keys: create distinct tenant IDs.
- Re-registration using an email already assigned to an active tenant: deny; no implicit transfer.
- Owner membership must be bound to the verified user and new tenant only.

### Database and failure tests
- Tenant + subscription creation rolls back together on any Business DB failure.
- No tenant or subscription DML is possible through `pos_neon_auth`.
- Ordinary `pos_neon_app` cannot use provisioning privilege or set a privileged RLS context to bypass policy.
- The provisioning credential/function cannot read or mutate unrelated business tables.
- Simulate Auth DB failure after Business commit; retry must resume the same request and must not duplicate the tenant/subscription.
- Simulate uncertain Business COMMIT acknowledgement; reconciliation must determine whether the tenant exists using the idempotency record.
- Concurrent duplicate requests with the same key create exactly one tenant and one initial subscription.
- Concurrent requests for the same owner email cannot create duplicate active tenant ownership.
- All tests use a dedicated synthetic Neon branch and isolated test credentials.

## 7. Remaining rollout gates

1. Perform a complete read-only preflight on the isolated Neon branch: legacy duplicate owner emails, duplicate active memberships, existing role grants/memberships, RLS enable/force state, policy definitions, migration prerequisites, and exact schema compatibility.
2. Review migrations 013–017 as one ordered security batch. Resolve every preflight conflict before any application.
3. Obtain explicit approval before creating the dedicated provisioner login or applying any SQL migration. Do not use owner credentials as a runtime workaround.
4. After approved isolated setup, run negative cross-role/RLS tests and synthetic two-database failure/retry tests.
5. Run lint, full unit tests, production build, and the integrated local smoke suite against the exact tested feature-branch SHA.
6. Update PR #2 with exact evidence. Keep it draft/unmerged until separate review and authorization.
7. Obtain separate explicit authorization before applying migrations to a shared database, merging a PR, or deploying.

## 8. Explicit non-actions

This document does not apply migrations, run SQL writes, create roles/functions/tables, create tenant records, alter credentials, merge PRs, change `main`, or deploy any environment.


## 9. Isolated-branch catalog audit (2027-01-02)

Read-only catalog inspection was performed against Neon branch
`local-run-neon-integration-20270102` (`br-wandering-salad-bs4jxrdf`),
database `pos_firebase_backup`. No SQL data writes or schema changes were run.

Confirmed table constraints:

- `tenants.owner_email` is globally unique; `tenant_id` is the primary key.
- `subscriptions.tenant_id` is a restrictive FK to tenants; `idempotency_key` is globally unique; a partial unique index allows only one row per tenant where `cancel_at_period_end=false`.
- `tenant_memberships` has a unique `(tenant_id,user_id)` key and requires `approved_by` and `approved_at` when status is active.
- `platform_owner_authorizations.user_id` is unique; status is constrained to active/suspended/revoked.

Confirmed RLS catalog state:

- `tenants` and `subscriptions` both have RLS enabled and FORCE RLS.
- Their admin write policies authorize `app.role` values `platform_admin` or `billing_worker`; tenant read policies also accept those values.
- `tenant_memberships` has FORCE RLS and the auth read policy is scoped to `app.current_user_id`.
- `auth_audit_events` has FORCE RLS and its insert policy is scoped to `app.current_user_id`.
- `platform_owner_authorizations` has RLS disabled on this isolated branch.

**Security consequence:** the business runtime's current transaction helper sets
`app.role='tenant_member'`, which is appropriately non-admin. The privileged
tenant/subscription policies depend on a custom GUC, not a database-authenticated
role identity. Therefore a future implementation must not let the ordinary
business runtime set an admin GUC and then use the existing admin policies as
proof of App Owner authorization. The active App Owner ledger check must occur
server-side, and the database write boundary must be independently constrained.

This catalog evidence reinforces the decision gate in section 3. It does not
authorize changing policies, granting roles, or applying migrations.


## 10. App Owner authorization lock — implementation batch (2027-01-02)

Added a transaction-scoped server helper:

- `src/server/auth/platformOwnerAuthorization.ts`
- `src/server/auth/platformOwnerAuthorization.test.ts`

The helper revalidates the exact session hash, immutable user ID, Google subject, active user state, and active `platform_owner_authorizations` row through the dedicated Auth DB pool. It holds `FOR SHARE` row locks on the session, user, and App Owner authorization records while the protected callback executes. This prevents a concurrent revocation or suspension update from committing during the protected Business DB transaction, provided the callback commits that Business transaction before returning.

The helper does not trust `principal.isPlatformOwner` as proof and performs no database writes itself. It is intentionally not yet wired to a provisioning API: the database provisioning privilege boundary, durable cross-database request ledger, and route/service recovery protocol remain release blockers. Unit tests use synthetic identities and a mock Auth client only.

CI must be confirmed against the exact latest feature-branch SHA before treating this batch as verified. No Neon migration, SQL write, role/function creation, tenant creation, merge, or deployment was performed.


## 11. Follow-up implementation-boundary audit (2027-01-02)

A second source audit was performed against feature-branch head
`d06608a855d3fd7c86d105f85fad0854f0933f4c`. It inspected the tracked migration
files, auth middleware, App Owner authorization helper, database runtime role
verification, and server route registration. No database connection or SQL
write was performed.

### Confirmed additional blockers

1. **The base tenant/subscription DDL is not present in the tracked migration
   directory.** The tracked migrations begin at
   `005_core_retail_restaurant_schema.sql`, which references pre-existing
   `tenants` and `subscriptions` tables but does not define them. The exact
   column types, enum definitions, defaults, constraints, indexes, triggers,
   and RLS policies therefore cannot be reconstructed safely from the tracked
   migration set alone. Before writing provisioning SQL, recover and version
   the authoritative baseline DDL or produce a reviewed schema-only export
   from the isolated Neon branch.

2. **The current Auth runtime cannot create the initial owner membership.**
   Migration 010 grants `pos_neon_auth` SELECT only on
   `tenant_memberships`. This is correct for ordinary session authentication,
   but it means the existing Auth pool cannot perform the required membership
   INSERT. Do not broaden this role casually. The provisioning design must
   separately specify a constrained Auth-side membership-creation boundary
   (and its exact database identity, RLS policy, audit behavior, and tests).

3. **No provisioning API is registered.** `server.ts` currently mounts health,
   auth, retail, restaurant, and purchasing routers only. The App Owner guard
   is a request-level check based on the session query result; it is not a
   substitute for transaction-time authorization. The new
   `runWithPlatformOwnerAuthorization` helper supplies that stronger
   revalidation/locking boundary, but no route calls it yet.

4. **The App Owner authorization helper is not a provisioning service.**
   Its callback contract requires the protected Business DB transaction to
   commit before returning. It does not solve cross-database request
   idempotency, membership creation, uncertain commit outcomes, or
   reconciliation. Those must be implemented as a separate durable workflow.

### Safe next implementation order

- Recover and review the authoritative tenant/subscription DDL from the
  isolated branch without changing it.
- Specify a separate least-privilege Auth membership writer and a separate
  Business provisioning boundary. Neither may rely on caller-controlled
  `app.role` values as proof of App Owner authority.
- Define the durable idempotency/reconciliation ledger and exact state
  transitions before adding route handlers.
- Add pure validation and failure-injection tests first; then add DB adapter
  tests using synthetic identities. Only after the schema and privilege
  boundaries are approved should a migration file or live database operation
  be considered.

These findings are release blockers, not permission to change Neon. No
migration was applied, no role or function was created, no tenant was
provisioned, and no PR was merged or deployed.

## 12. Isolated Neon schema-only recovery (2027-01-02)

The missing baseline DDL noted in section 11 was recovered through read-only
catalog inspection of the isolated branch
`local-run-neon-integration-20270102` (`br-wandering-salad-bs4jxrdf`),
database `pos_firebase_backup`. This closes the immediate schema-discovery
gap for design work, but the authoritative baseline DDL still needs to be
versioned in the repository before a provisioning migration is authored.

### Verified tenant columns

`tenants` contains: `tenant_id` (text PK), `business_name` (text, 2–160
characters), `owner_user_id` (uuid, NOT NULL), `owner_email` (text, unique),
`business_type` (text, default `retail`), `tier` (`billing_tier` enum,
default `free`), `status` (`tenant_lifecycle_status` enum, default
`Registered`), `payment_status` (`tenant_payment_status` enum, default
`Paid`), `onboarding_stage` (`onboarding_stage` enum, default
`Registered`), `currency` (char, default `MMK`), `region` (text, default
`MM-YGN`), `sync_enabled` (boolean, default false), onboarding/activity
timestamps, optional trial/grace/churn timestamps, and created/updated
timestamps.

### Verified subscription columns

`subscriptions` contains UUID `id` (generated by default), `tenant_id`
(text FK to tenants, RESTRICT), `tier` (`billing_tier`), `cycle`
(`billing_cycle`, default `monthly`), `auto_renew`, `cancel_at_period_end`,
`unit_price_minor` (bigint, non-negative), `currency` (char, default MMK),
`credit_balance_minor` (bigint, non-negative), required period start/end,
optional trial/grace end, optional gateway fields, optional scheduled downgrade,
unique `idempotency_key`, and timestamps. The period check requires end after
start; a partial unique index permits one row per tenant where
`cancel_at_period_end=false`.

### Verified enum values

- `billing_tier`: `free`, `basic`, `pro`, `enterprise`.
- `billing_cycle`: `monthly`, `annual`.
- `tenant_lifecycle_status`: `Registered`, `KYC_Pending`,
  `KYC_Verified`, `Trial`, `Active`, `Past_Due`, `Grace`,
  `Suspended`, `Cancelled`, `Churned`.
- `tenant_payment_status`: `Paid`, `Past Due`, `Grace`, `Delinquent`.
- `onboarding_stage`: `Registered`, `KYC`, `Live`.

### Verified Auth/RLS facts

- `tenant_memberships` has UUID `id`, tenant/user FKs, role constrained to
  `owner`, `manager`, `cashier`, `kitchen`, or `viewer`, status constrained
  to `pending`, `active`, `suspended`, or `revoked`. Active membership
  requires both `approved_by` and `approved_at`.
- `tenants` and `subscriptions` have RLS enabled and FORCE RLS. Their
  administrative policies rely on caller-set `app.role` values
  `platform_admin` or `billing_worker`; this is not an acceptable proof of
  App Owner identity for the ordinary runtime.
- `tenant_memberships` has RLS enabled and FORCE RLS. The observed Auth policy
  is SELECT-only and scopes reads to `app.current_user_id`.
- `platform_owner_authorizations` currently has RLS disabled on this isolated
  branch. Access is controlled by table grants; do not treat this as a reason
  to expose its privileges to a browser or business runtime.
- The `tenants.owner_user_id` column is NOT NULL. The catalog output did not
  show a foreign-key constraint for this column; the provisioning service must
  still resolve it from the verified `app_users.id` and tests must assert
  exact owner binding.

This was schema/catalog inspection only. No tenant rows were inserted, no
migration was applied, no role or policy was changed, and no branch data was
modified.

## 13. Provisioning retry/idempotency contract (2027-01-02)

Added pure, database-independent request and ledger decision modules:

- `provisioningRequest.ts` canonicalizes the allowed request fields and
  calculates a server-side SHA-256 payload digest. Client-supplied owner IDs,
  owner emails, state values, and payload digests are not part of the accepted
  request contract.
- `provisioningLedgerContract.ts` determines whether a request may start,
  resume the Auth membership stage, finalize, replay a completed response,
  stop after terminal failure, or require manual reconciliation.
- A reused idempotency key with a different canonical payload is a conflict.
- A completed retry returns the already committed tenant identity; it must
  never create a second tenant.
- The planner treats timestamps and tenant ID as durable evidence only after
  the caller reads the ledger and independently verifies the matching records
  in both databases. It is not a substitute for row locking or database
  constraints.

Synthetic unit tests cover initial requests, payload conflicts, business-only
commit recovery, two-database completion, completed replay, contradictory
evidence, terminal failures, and retryable recovery.

**Important limitation:** these modules are pure contracts, not a persistent
ledger or a provisioning API. No ledger table, membership writer, database
role, route, or migration has been created. The next implementation must add
the durable ledger in the appropriate Auth-side database boundary and prove
its uniqueness/locking guarantees before any cross-database orchestration is
enabled. No Neon data was changed.

## 14. Auth-side owner membership writer boundary (2027-01-02)

Added draft migration `013_platform_owner_membership_writer.sql` and static
migration tests.

The migration grants `pos_neon_auth` **INSERT only** on
`tenant_memberships`. Its forced-RLS INSERT policy permits only a new
`owner` membership with `active` status, a non-null approval timestamp,
and `approved_by` equal to the transaction-local
`app.current_user_id`, where that user must have an active
`platform_owner_authorizations` row.

It intentionally does not grant UPDATE or DELETE. Existing memberships cannot
be modified or revoked through this writer boundary. The existing membership
SELECT policy is preserved.

This is defense in depth, not the complete provisioning service. Application
code must still use the exact live App Owner session and row-lock authorization
helper, resolve the target owner user from server-side `app_users`, verify
that the Business DB tenant's `owner_user_id` matches that user, and commit
the Business tenant/subscription transaction before inserting the Auth
membership. The RLS GUC is not cryptographic proof against a compromised
server credential.

**Not applied:** migration 013 is a source artifact only. No Neon role grant,
RLS policy, table, row, or data was changed. The dedicated Auth credential
and a transactional membership writer have not been enabled. Static tests
must pass in CI before this migration is considered reviewable.

## 15. App Owner membership writer orchestration (2027-01-02)

Added `src/server/platformOwner/ownerMembershipWriter.ts`.

The writer uses the existing transaction-time App Owner authorization helper.
The helper now passes its locked Auth client into the callback, while retaining
FOR SHARE locks on the exact live session, active user, and active App Owner
authorization row.

The writer's required order is:

1. Begin the Auth authorization transaction and lock the exact App Owner
   session/user/authorization records.
2. Run the injected Business DB provisioning callback. That callback must
   commit the tenant and subscription and return the canonical tenant ID plus
   the target owner user ID resolved from server-side identity data.
3. Reject mismatched tenant evidence or a malformed target owner UUID.
4. Set transaction-local `app.current_user_id` to the verified App Owner.
5. Insert an active owner membership with the verified App Owner as
   `approved_by`.
6. If the unique tenant/user key already exists, replay only an exact active
   owner membership approved by this same App Owner; otherwise require manual
   reconciliation.

The target tenant owner is deliberately distinct from the approving App Owner.
The request does not supply the target owner's UUID. The Business callback is
responsible for proving that the committed `tenants.owner_user_id` matches
the server-resolved target owner.

Synthetic tests cover Business-before-Auth ordering, Business failure before
membership insert, tenant mismatch rejection, exact idempotent replay, and
conflicting membership reconciliation.

**Important failure boundary:** if Business commit succeeds and Auth membership
insert fails, the tenant remains committed without membership. The durable
provisioning ledger/retry workflow must recover that state. The writer does
not pretend the two PostgreSQL databases share an atomic transaction.

**Not enabled:** this code is not mounted on an HTTP route, no live Neon
transaction has been run, and migration 013 has not been applied. The
Business callback remains an injected contract; no tenant/subscription SQL
writer is implemented by this module.

### Transaction commit clarification

The membership writer uses the App Owner authorization helper's explicit
Auth-transaction commit mode. Read-only App Owner authorization callbacks
continue to roll back their Auth transaction after the protected Business
transaction commits. The membership writer is the narrow exception: after the
Business callback returns committed tenant evidence and the Auth membership
insert succeeds, it commits the Auth transaction so the membership is durable.

The production entry point acquires one dedicated Auth connection and runs one
authorization transaction; it does not nest a second transaction on the same
connection. If Auth commit fails, the connection is destroyed and the request
must be treated as an uncertain/partial saga outcome for durable-ledger
reconciliation. The Business tenant may already exist, so automatic tenant
recreation is prohibited.

## 16. Durable provisioning ledger schema draft (2027-01-02)

Added source-only migration `014_platform_owner_provisioning_ledger.sql` and
static migration tests.

The proposed ledger stores:
- globally unique UUID idempotency key and canonical SHA-256 payload hash;
- immutable-by-application App Owner requester identity;
- explicit provisioning state;
- tenant ID plus Business commit timestamp as paired evidence;
- Auth membership commit timestamp and final completion timestamp;
- a bounded machine-readable failure code and audit timestamps.

Database checks reject membership evidence without Business commit evidence,
completion without membership evidence, and impossible evidence for the
requested/business-committed/membership-committed/completed states. A tenant
foreign key prevents a ledger from claiming a nonexistent Business tenant.

Forced RLS scopes records to the active App Owner requester. Only
`pos_neon_auth` receives SELECT/INSERT/UPDATE; the business role and PUBLIC
are explicitly denied, and no DELETE grant is provided. Application code must
lock each existing request row `FOR UPDATE`, compare requester and payload
hash, and derive every commit marker from actual database commit results.

**Design boundary:** the schema does not itself enforce immutable payload
hashes or monotonic transitions with a trigger. Those must be enforced by the
transactional ledger repository and its row-locked state transition checks.
Do not treat a client-supplied state or timestamp as evidence.

**Not applied:** migration 014 remains a source artifact. No table, policy,
grant, role, function, or row was created or changed in Neon. Static tests and
the exact feature-branch CI are required before considering it ready for a
synthetic database review.

## 17. Row-locked durable ledger repository (2027-01-02)

Added `src/server/platformOwner/provisioningLedgerRepository.ts` and synthetic
unit tests.

The repository accepts only a caller-owned Auth transaction client and the
already verified App Owner principal. It does not acquire a pool, open or
close transactions, or execute against Neon by itself. This keeps transaction
ownership with the authorization/membership orchestration layer.

Its operations are:

1. `createOrLockProvisioningRequest`: insert the initial row once using the
   unique idempotency key; on conflict, lock the existing row `FOR UPDATE`,
   then require the same verified requester and server-computed payload hash.
   A row belonging to another App Owner is reported as a generic conflict.
2. `recordBusinessCommit`: record the canonical tenant ID and Business
   commit marker only after the caller has observed a successful Business
   transaction commit. A different tenant cannot replace existing evidence.
3. `recordMembershipCommit`: require the exact matching Business evidence,
   then write the membership marker. It is designed to run in the same Auth
   transaction as the owner-membership insert, so membership and its ledger
   evidence either commit together or roll back together.
4. `recordProvisioningCompleted`: finalize only after both commit markers
   exist. Completion is idempotent.
5. `recordProvisioningFailure`: write a normalized failure code without
   erasing any durable commit evidence. Completed and terminal records are
   immutable.

Every state-changing operation first locks the request row. The repository
does not accept caller-supplied requester IDs, state values, commit timestamps,
tenant IDs from an HTTP payload, or payload digests. Tenant IDs passed to the
Business-evidence method must originate from the committed Business callback.

**Integration still pending:** the current membership writer has not yet been
changed to call `recordMembershipCommit` in its membership transaction. No
provisioning route or Business tenant/subscription writer is mounted. The
repository and tests are source-only; migrations 013 and 014 remain unapplied.
No Neon SQL writes, migrations, role changes, or deployments were performed.

## 18. Durable provisioning saga orchestration (2027-01-02)

Added `src/server/platformOwner/provisioningOrchestrator.ts` and synthetic
failure/retry tests.

The orchestration now separates the Auth-side durability boundaries:

1. Revalidate the live App Owner and create/lock the idempotency ledger row.
   Commit that request claim before any Business write.
2. Call an injected Business tenant ensure/recovery function outside the Auth
   transaction. It must be idempotent on the canonical idempotency key and
   return the same tenant and server-verified tenant owner on uncertain-commit
   retries. When a tenant ID is already recorded, the callback receives it and
   must resolve/reuse that tenant rather than create another.
3. Revalidate App Owner authority in a new Auth transaction and persist the
   Business commit evidence.
4. Revalidate again, then insert/replay the exact owner membership and record
   `membership_committed` in the **same Auth transaction**. Either both
   membership and ledger marker commit or neither does.
5. Revalidate once more and mark the request completed only after both durable
   commit markers are present.

Terminal-failure rows are rejected before the Business callback can run.
Every Auth phase uses the dedicated App Owner authorization helper and sets
the transaction-local RLS requester context from the verified principal.
Synthetic tests cover phase ordering, Business failure before membership,
recovery of an already-recorded tenant, idempotent membership replay, and
terminal-failure blocking.

**Remaining boundary:** the Business tenant ensure callback is still injected;
there is no concrete tenant/subscription SQL writer or HTTP route. The
orchestrator is not mounted or exposed to clients. Migrations 013 and 014
remain unapplied, and no Neon writes or deployments were performed.

## 19. Dedicated Business tenant/subscription writer (2027-01-02)

Added `src/server/auth/tenantOwnerApproval.ts`,
`src/server/platformOwner/businessTenantWriter.ts`, and synthetic tests.

The App Owner supplies the intended tenant-owner email as an approval target.
The email is normalized and included in the canonical provisioning payload
hash, but the client never supplies a user UUID. Under the live App Owner Auth
transaction, the server resolves the email to exactly one existing
`app_users` row with `email_verified=true` and `status='active'`, holding a
`FOR SHARE` lock. The target identity is re-resolved before membership insert;
a changed or inactive target is rejected.

The Business writer uses a separate `PROVISIONING_DATABASE_URL` connection,
not `DATABASE_URL` and not `AUTH_DATABASE_URL`. It acquires a transaction
advisory lock derived from the provisioning idempotency key, then uses the
unique subscription idempotency key as the durable recovery anchor. Tenant
and subscription rows are inserted in one Business transaction. The tenant ID
is generated independently as a random `store_<32 hex chars>` value and is
never derived from the App Owner or tenant-owner UUID.

On retry, the writer returns the already committed tenant only when every
immutable tenant/subscription field matches the canonical request and the
server-resolved owner. An existing owner email under a different idempotency
key is not silently adopted; it requires explicit App Owner reconciliation.
Subscription periods are generated from the database clock using the selected
monthly or annual billing cycle. No customer/payment records are created.

### Provisioning database-role isolation

Added source-only migration
`015_platform_owner_provisioning_runtime.sql`. It requires an out-of-band,
dedicated `pos_neon_provisioner` login with no elevated role attributes or
role memberships. The role receives only SELECT/INSERT on `tenants` and
`subscriptions`; it has no UPDATE/DELETE and no Auth-table access.

The existing tenant/subscription RLS policies trusted caller-set
`app.role='platform_admin'` / `billing_worker'` values. That is not proof
of App Owner identity because the ordinary business role can set a GUC. The
new migration replaces those privileged policy branches with the dedicated
database identity `current_user='pos_neon_provisioner'`. Ordinary
`pos_neon_app` cannot gain platform provisioning access by setting
`app.role`. Production startup verification now checks the dedicated
provisioner role's exact table privileges and rejects role memberships,
ownership, schema CREATE, or other table access.

**Not applied / not configured:** migration 015 remains source-only.
`PROVISIONING_DATABASE_URL` is not assumed to exist and must be configured
only in the server secret manager after the dedicated role is safely
provisioned. No role was created, no migration was applied, and no Neon data
was written. The new Business writer has not been exposed through an HTTP
route.

## 20. App Owner provisioning API boundary (2027-01-02)

Added `src/server/platformOwnerRouter.ts` and mounted it at
`/api/platform-owner` in `server.ts`.

The only new endpoint is `POST /api/platform-owner/tenants/provision`.
It requires the HttpOnly server session and the freshly resolved App Owner
guard, then the orchestration revalidates the exact session and active owner
ledger inside every Auth transaction. A dedicated rate limiter is applied.
The request body contains the idempotency key, business details, subscription
details, and the App Owner-selected tenant-owner email. It cannot select a
user UUID, tenant ID, membership ID, ledger state, or commit timestamps.

The route returns only the Store ID, final provisioning state, and whether
the tenant was newly created. It does not expose database errors or stack
traces. Idempotency conflicts and reconciliation cases return conflict
responses; other internal failures return a generic retry/reconciliation
message.

**Deployment gate:** the endpoint is source-wired but is not production-ready
until migration 015 is reviewed/applied in the isolated synthetic database,
the dedicated `pos_neon_provisioner` role and server-only secret are
provisioned, and all negative cross-role/RLS tests pass. No migration,
credential, database role, deployment, or live tenant write has been
performed.

The current session middleware requires exactly one active tenant membership
per user and does not yet implement an explicit multi-tenant selector. The
owner resolver therefore rejects a target user who already has an active
membership in another tenant. During a retry it permits only the same tenant
already recorded by this idempotency request. This prevents a successful
provisioning from creating an owner account that the existing login flow would
then block as ambiguous.

## 21. Owner membership visibility under Auth RLS (2027-01-02)

The target-owner resolver must detect an active membership on another tenant.
The existing `tenant_memberships` Auth RLS policy exposes only the current
user's own memberships, so an App Owner transaction could not safely infer
the target user's membership state from that policy alone.

Added source-only migration
`016_platform_owner_membership_identity_check.sql`. It adds a SELECT policy
for `pos_neon_auth` that permits cross-user membership visibility only when
the transaction-local requester has an active
`platform_owner_authorizations` row. The existing self-read policy remains.
The application still must first run the transaction-time App Owner helper,
which locks the exact live session, active user, and owner authorization row.
The policy is defense in depth; the GUC is not cryptographic proof.

Migration 016 is not applied. No role, policy, table, or data was changed in
Neon.

New tenant rows intentionally retain the schema's `Registered` lifecycle and
`Registered` onboarding stage. The initial subscription record does not by
itself grant POS entitlement. The existing tenant middleware requires an
explicit entitled lifecycle (`Active`, `Trial`, or `Grace`) and valid
subscription/trial/grace dates. This provisioning path therefore does not
silently activate unpaid tenants or invent a trial duration. Activation and
payment/trial policy remain a separate App Owner/billing decision.

## 22. Database-enforced single active membership invariant (2027-01-02)

The current login and tenant authorization paths require exactly one active
tenant membership per user. The App Owner resolver checks that invariant
before provisioning, but an application preflight alone cannot prevent a
concurrent membership writer from racing between the check and the insert.

Added source-only migration
`017_one_active_tenant_membership_per_user.sql`. It first checks for legacy
users with more than one active membership and aborts without changing data
if any are found. If clean, it creates a partial unique index on
`tenant_memberships(user_id)` where `status='active'`. This makes the
single-active-membership rule a database concurrency invariant, not merely an
application assumption.

Migration 017 is not applied. If the preflight finds existing duplicate
active memberships, they must be reconciled manually before considering the
migration.

The production startup verifier for the dedicated provisioning connection also
rejects any sequence privileges and any executable SECURITY DEFINER function,
in addition to checking table privileges, role memberships, schema CREATE,
and object ownership. This keeps the provisioner limited to its two intended
tables and prevents a function-based privilege escalation path.

Migration 015 also performs a case-insensitive duplicate-owner-email preflight
before creating its unique index. If legacy tenant records contain email
duplicates that differ only by casing, the migration aborts and requires
manual reconciliation rather than silently choosing an existing tenant.


## 23. Current feature-branch and local UI verification (2027-01-02)

The App Owner onboarding panel is now implemented in `src/App.tsx` and `src/style.css`. The browser session check confirms `authenticated: true` and `platformOwner: true`; the panel is visible only for the server-resolved active App Owner principal. Ordinary Retail/Restaurant access remains membership- and entitlement-gated. The UI does not grant tenant access by itself.

The latest feature-branch commits add the App Owner onboarding form and style it. Push CI and pull-request CI passed for the exact latest UI commit `f31278d5ae87b9b6699f05932a4c2f6e14ec63e6` (App checks: success). PR #2 remains open, draft, and unmerged.

**Not yet verified:** local PowerShell lint/test/build after pulling the latest commit, provisioner credential setup, migrations 013–017 application, synthetic end-to-end tenant provisioning, hosted deployment, and production readiness. Do not submit the onboarding form until the isolated database role/migration review and explicit approval are complete. No tenant, subscription, or membership rows were written as part of this UI work.


## 24. Second isolated Neon provisioning preflight (2027-01-02)

A follow-up read-only catalog/data preflight was run against the same isolated
branch `local-run-neon-integration-20270102`
(`br-wandering-salad-bs4jxrdf`), database `pos_firebase_backup`. No DDL,
DML, role changes, or migration execution occurred.

### Results

- Case-insensitive duplicate tenant owner emails: **0 groups found**. The
  duplicate preflight in migration 015 currently has no observed data conflict.
- Users with more than one active tenant membership: **0 users found**. The
  duplicate preflight in migration 017 currently has no observed data conflict.
- `pos_neon_app` and `pos_neon_auth` both remain non-superuser,
  non-BYPASSRLS, non-CREATEROLE, non-CREATEDB, non-replication,
  NOINHERIT login roles.
- `pos_neon_provisioner` does **not** exist on this branch. Migration 015
  therefore cannot yet be applied; do not substitute the database owner or
  either existing runtime role.
- The live catalog still contains the four legacy privileged policies:
  `tenants_select_policy`, `tenants_write_admin_only`,
  `sub_tenant_iso`, and `sub_admin_write`. Their administrative branches
  still trust caller-set `app.role` values. This confirms the previously
  identified P0 is still present and migration 015 has not been applied.
- Current table grants still give `pos_neon_app` SELECT/INSERT/UPDATE/DELETE
  on `tenants` and `subscriptions`. Migration 015 is intended to remove
  the privileged RLS policy paths, not to remove these existing table grants.
  The effective post-migration denial must therefore be proven by RLS negative
  tests using the ordinary app role, including attempts to set
  `app.role='platform_admin'` and `app.role='billing_worker'`. Do not
  regard the grants alone as proof of access or denial.
- `pos_neon_auth` currently has only SELECT on `tenant_memberships`;
  migration 013's INSERT capability is not yet enabled. Its current grants
  include INSERT/SELECT on `platform_owner_authorizations`, which must remain
  server-side and must not be exposed to the browser.

### Gate decision

The data preflights for migrations 015 and 017 are currently clean, but the
privilege boundary is **not ready**: the dedicated provisioner role is absent,
the old GUC-trusting policies remain live, and migrations 013–017 have not
been applied. Before any approved SQL change, create and verify the dedicated
role out-of-band, review exact migration ordering and grants, and prepare
negative tests proving the ordinary app role cannot use caller-set admin GUCs
to read all tenants or write tenant/subscription rows. This read-only audit
does not authorize any of those changes.


## 25. Provisioning failure-state integration gap (2027-01-02)

A source-level cross-check of the provisioning orchestrator and ledger
repository found that `recordProvisioningFailure()` is implemented and unit
tested, but the production `provisionTenantWithOwnerMembership()` orchestrator
does not currently call it. Consequently, a phase failure can leave the
durable ledger at its last successful state (for example, `requested` or
`business_committed`) with no `last_error_code`, even though a retry remains
safe because the Business writer and membership phase are idempotent.

This is not evidence of duplicate tenant creation, but it weakens operational
visibility and makes the declared `retryable_failure` /
`reconciliation_required` states less useful than intended.

### Required follow-up before provisioning release

- Add a narrowly scoped failure-annotation path after the initial ledger claim.
- Never attempt to annotate after App Owner authorization has been revoked or
  when the idempotency key belongs to another requester / payload.
- Preserve all existing Business and membership commit evidence.
- Use only normalized, non-sensitive error codes; never persist raw SQL errors,
  user input, credentials, or stack traces.
- Treat identity conflicts and uncertain cross-database outcomes as
  reconciliation-required only when evidence supports that classification;
  otherwise use retryable failure.
- If the annotation transaction itself fails, preserve the original error and
  rely on durable commit evidence for retry.
- Add tests for failures before Business commit, after Business commit, during
  membership commit, and when App Owner authorization is revoked.
- Do not make this change by applying SQL to the live Neon branch. It is an
  application-code and synthetic-test change first.

Release gate: this gap must be closed and covered by CI before enabling the
Tenant Provisioning UI against a configured dedicated provisioner role.


## 26. Purchase-order domain implementation audit (2027-01-02)

A source-only review of `migrations/011_stock_movement_ledger.sql`,
`migrations/012_purchase_order_domain.sql`, `purchaseOrderService.ts`,
and `purchaseOrderRouter.ts` found that the current purchase-order domain
supports draft creation, listing, and maker/checker transitions. Migration 012
explicitly reserves inventory mutation for a separate receiving/posting
service, but no receipt-posting endpoint or service is currently wired.

The current draft input accepts `receivedQty` and `unitCostReceived` and
persists these values and a received total before any stock posting workflow.
This must not be interpreted as inventory having been received: the draft
creation audit explicitly says inventory was not changed. The user-facing
workflow must clearly distinguish planned/entered receipt data from posted
inventory until the separate receipt approval and posting transaction exists.

### Required implementation before purchase receiving is production-ready

- Separate ordered quantities from a draft receipt proposal; do not make a
  draft's received values appear as posted stock.
- Implement a receipt submission and independent checker/override workflow
  using the existing receive-maker/checker columns and status vocabulary.
- Post receipt atomically: lock the approved PO and lines, validate remaining
  quantities and variance reasons, create/reuse product batches and inventory
  cost layers, update warehouse stock, append stock movements and purchase
  records, then mark the PO posted.
- Add an immutable receipt idempotency key and retry/replay checks. A retry
  must not add stock, batches, cost layers, or purchase rows twice.
- Add concurrency tests for two simultaneous receipt posts and for receipt
  versus cancellation/edit attempts.
- Add synthetic-only rollback tests proving all inventory and accounting
  effects roll back together on any posting failure.
- Keep this work source-only until the receipt schema and transaction boundary
  are reviewed. Do not apply migrations or write to the live Neon branch.

A separate API hardening change also replaces raw exception-message responses
in the purchase-order router with generic operation errors while retaining
authorization status codes. This prevents SQL and internal implementation
details from being reflected directly to clients.

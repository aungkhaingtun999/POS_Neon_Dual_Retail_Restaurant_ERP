# Firebase-to-Neon Migration Plan

## Scope and isolation

- Source repository: `aungkhaingtun999/POS_Firebase_Backup` (read-only for this migration).
- Target repository: `aungkhaingtun999/POS_Neon_Dual_Retail_Restaurant_ERP`.
- Target branch: `feat/neon-pos-ui-migration-20270101`.
- Database: Neon PostgreSQL, database `pos_firebase_backup`.
- Do not add Firebase SDK, Firebase configuration, Firestore calls, Firebase credentials, or production customer data to the target.
- Keep the existing target landing page and working Neon health endpoint until replacement screens are connected to verified backend APIs.

## Verified starting point

- Target React/Vite/Express app installs, type-checks, builds, and starts locally on Windows.
- Local `.env` is loaded without exposing the connection string.
- A direct read-only PostgreSQL query succeeded against Neon as role `pos_backup_owner`.
- `GET /api/health/db` returned `ok: true`, `connected: true`, `schemaReady: true`, and an empty `missingTables` list.
- This proves the connection and required-table health check; it does not prove that the full POS workflows have been migrated.

## Source application areas identified

- Main workspace and navigation: `src/App.tsx`, `src/main.tsx`.
- Retail checkout UI: `src/views/PosView.tsx`.
- Restaurant ordering UI: `src/components/restaurant/PosRestaurantMode.tsx`, `OrderCheckoutModal.tsx`.
- Shared domain types: `src/types/erp.ts`.
- Retail persistence/business rules: `src/services/erpService.ts`.
- Restaurant persistence/business rules: `src/services/restaurantService.ts`.
- Shared styling: `src/index.css`.
- The source UI and services have direct Firebase Auth/Firestore dependencies. They must not be copied into the target as-is.

## Migration sequence

1. **Inventory and contract mapping**
   - Map source domain types, screens, operations, and data dependencies to target PostgreSQL tables and server services.
   - Separate pure business logic from Firestore persistence.
   - Identify missing schema fields and indexes before implementing endpoints.
2. **Authentication and tenant boundary**
   - Define a server-verified identity/session contract and tenant resolution.
   - Keep tenant IDs out of trusted client authority.
   - Enforce tenant context and RLS in database transactions.
3. **Retail vertical slice**
   - Port product/catalog read and search.
   - Port cart pricing, tax/discount calculation, checkout, payment recording, and FIFO stock consumption.
   - Expose authenticated APIs and connect the Retail UI.
4. **Restaurant vertical slice**
   - Port table state, order lifecycle, kitchen queue, recipe/ingredient deductions, and settlement.
   - Connect Restaurant POS and Kitchen Display UI.
5. **Remaining ERP modules**
   - Purchasing, stock transfers, refunds, reports, accounting, SaaS administration, and exports.
6. **Verification**
   - Use synthetic tenants and test sales only.
   - Test cross-tenant isolation, idempotent checkout, FIFO correctness, refunds, restaurant settlement, and concurrent stock guards.
   - Run lint, build, and focused tests after each vertical slice.

## Current limitations / next implementation target

- The target currently contains a landing/control-center UI and backend foundation services; it is not yet the full POS.
- The source `PosView.tsx` and `erpService.ts` are large and depend on many Firebase-specific modules. A wholesale copy would break the target and violate the Neon-only architecture.
- Next implementation should be a dependency-aware Retail catalog vertical slice: inspect target schema and existing `retailCatalogService`, map source product/category fields, then add authenticated API contracts and a small real catalog screen. Do not expose tenant-scoped database operations publicly before server-side authentication/authorization is in place.

## Progress update — 2027-01-01

- Added authenticated Retail API routes for product search and atomic checkout.
- Added authenticated Restaurant API routes for table listing/state, order creation, KDS queue/item transitions, settlement, recipe maintenance and ingredient estimates.
- Retail and Restaurant routes derive tenant identity from the verified session and tenant authorization middleware; cashier identity is server-derived.
- Retail checkout now validates that the selected warehouse is active and belongs to the verified tenant.
- OAuth callback no longer joins the RLS-protected tenants table before a tenant GUC is set. Tenant lifecycle/subscription validation remains in the tenant-access middleware.
- These are backend API foundations. The React Retail/Restaurant screens are not yet connected, and no Neon migrations were applied.
- CI workflow run results were not returned for the latest commits; build/test status remains unverified.

### Latest implementation increment

- Connected the React workspace to the authenticated Retail product and active-warehouse APIs.
- Added a Retail cart with quantity accumulation, MMK total calculation and cash checkout submission. The server remains authoritative for product prices, stock, FIFO consumption, payment-total equality and atomic sale writes.
- Connected Restaurant tables and KDS queue to the restaurant APIs, including the allowed kitchen status progression controls.
- Hardened dine-in table locking: a new order can no longer reuse an occupied table or overwrite an existing active order.
- Added a tenant-scoped active warehouse listing endpoint for Retail checkout.
- UI remains an early operational slice: Restaurant order entry/settlement UI, refunds, multiple payment methods (including KPay/Wave Money), customer management, full inventory and reporting screens remain to be built.
- No Neon migrations or production deployments were performed. Build/lint/test status is still unverified because no GitHub Actions workflow run was returned for the latest commit.

### Restaurant order entry and menu data isolation

- Added a Restaurant order-entry UI for menu item selection, quantity and free-table dine-in / takeaway order creation.
- Restaurant menu is now served by a dedicated tenant-scoped endpoint exposing only menu identifiers, names, item types and sale prices. It does not return retail product cost prices.
- The UI refreshes table occupancy and kitchen queue after order creation.
- Restaurant settlement/payment UI is not complete. Retail UI currently supports cash checkout only; external KPay/Wave Money provider integration is not implemented.


### Restaurant bill and checkout replay hardening

- Added a tenant-scoped Restaurant order-summary endpoint with billable line items, table details and settlement state.
- Added Restaurant bill review and cash-settlement controls to the UI. Settlement uses the server-returned bill total and an active tenant warehouse; it does not expose a live payment gateway.
- Restaurant settlement recalculates the bill from non-cancelled kitchen items plus stored discount, service charge and tax values. Cancelled kitchen items are excluded from sale lines and the settlement amount.
- Restaurant settlement retries now compare invoice number, currency and payment lines against the already committed sale. Reusing an order's settlement key with a different payment payload is rejected.
- Retail checkout retries now serialize on a tenant/idempotency-key advisory transaction lock and compare the stored invoice, customer, location, currency, totals, sale items and payment lines. A reused key with a different checkout payload is rejected.
- These changes are committed on the feature branch only. They have not been type-checked or exercised against Neon in this turn. GitHub Actions did not return a workflow run for the latest commit; no CI PASS is claimed.
- Known limitation: the current sales schema does not persist the checkout warehouse as a sale-level field. A retry with an identical sale/payment payload but a different warehouse cannot be fully fingerprint-compared for non-stock-tracked items. A future additive schema change should persist an immutable request fingerprint and warehouse ID before production use.
- Do not apply migrations 006–008 or run settlement against real customer orders until the runtime role, OAuth, RLS and synthetic end-to-end tests are verified.


### FIFO and checkout hardening follow-up

- Quantity precision validation now checks the canonical decimal representation rather than multiplying a JavaScript number by 1,000; this avoids rejecting valid three-decimal quantities due to binary floating-point representation.
- Retail and Restaurant recipe FIFO paths now compare the exact PostgreSQL numeric inventory-balance quantity with the sum of remaining FIFO batch quantities while the relevant batch rows and balance row are locked. Missing or divergent balance/batch ledgers abort the transaction before deduction.
- Retail and Restaurant settlement normalize and allow only the supported manual methods: cash, KPay, Wave Money and other. This is payment-record validation only; no live payment gateway is integrated.
- Restaurant settlement validates that the selected warehouse is active and belongs to the verified tenant.
- Additive migration 009 has been prepared to persist the sale-level warehouse ID with a tenant-safe composite foreign key. It is not applied. Both checkout paths compare the selected warehouse on idempotency replay and persist it on new sales.
- CI run #107 exposed an escaping defect in the new quantity test; the regex was corrected in commit 123d12a. The corrected commit's CI is being verified separately. No CI PASS is claimed for later commits until their exact HEAD checks complete.


### Security and persistence audit — 2027-01-01 continuation

- Corrected quantity validation to use decimal-string precision and added tests for valid three-place values and out-of-range values. A regex escaping defect found by Run #107 was corrected; the later exact commit CI runs passed.
- Added exact PostgreSQL numeric comparison between FIFO batch totals and inventory balance rows while locking both ledgers. Divergence and missing balances now abort checkout/recipe consumption.
- Retail and Restaurant settlement use a shared manual payment-method allowlist (cash, kpay, wave_money, other). This records payment information only; live KPay/Wave Money gateways are not integrated.
- Restaurant settlement validates an active warehouse in the authenticated tenant.
- Added migration 009 to persist sales.warehouse_id, with a composite tenant-safe FK and index. Both current sale creation paths write the warehouse and both replay paths compare it. Migration 009 is not applied; legacy sales retain NULL warehouse IDs and cannot be safely replayed under the new warehouse comparison without reconciliation.
- Added a safe-cent upper-bound guard to money rounding so values beyond JavaScript's exact integer-cent range are rejected rather than silently altered.
- Read-only Neon catalog inspection confirms gl_accounts is a global chart-of-accounts reference table: no tenant_id, primary key account_code, and journal_lines.account_code references it. Migration 008 now restricts the runtime role to SELECT on this global table.
- Auth review found that migrations 006–007 create server-managed auth tables without RLS and migration 008 grants DML on all public tables. Explicit CSRF Origin checks and OAuth rate limiting are also missing. These remain production blockers / hardening tasks.
- No Neon migrations were applied, no credentials were changed, and no production deployment occurred.
- Database concurrency, cross-tenant negative tests, OAuth end-to-end, and settlement rollback tests have not been run against Neon. The FIFO/settlement conclusions above are code-level audit findings, not claims of live concurrency verification.


### Read-only Neon catalog verification

- Read-only catalog inspection of the current Neon main branch confirms public.sales has no warehouse_id column.
- public.warehouses has the required UNIQUE (tenant_id, id) key, so migration 009's composite foreign key target is valid.
- public.gl_accounts has no tenant_id and is referenced by journal_lines.account_code; it is a global reference chart. Runtime DML is revoked in the unapplied migration 008.
- These were metadata-only inspections. No SQL statements, migrations, data writes, role changes, or credentials were executed.


### Authentication runtime isolation — continuation

- Split the server into two PostgreSQL pools: business DATABASE_URL and dedicated AUTH_DATABASE_URL. Auth routes/session/membership reads do not fall back to the business pool.
- Migration 008 now excludes auth tables and the auth audit sequence from pos_neon_app grants, including on reapplication.
- Migration 010 creates pos_neon_auth, grants only the current auth operations, creates shared OAuth rate-limit storage, and explicitly revokes auth table/sequence access from PUBLIC and pos_neon_app.
- Added exact Origin checks for all unsafe /api methods and production APP_ORIGIN validation.
- Added shared PostgreSQL OAuth start/callback rate limiting with HMAC-obscured client identifiers.
- Production startup verifies the connected business/auth role identities, privilege flags, table ownership, cross-runtime table permissions, and audit sequence separation.
- OAuth state is now consumed in a short transaction before contacting Google's token endpoint; the database row lock is not held during network I/O.
- Added unit tests for same-origin validation and HMAC rate-limit keys. Current exact-HEAD CI must be green before treating this code batch as verified.
- Migrations 006–010, AUTH_DATABASE_URL, APP_ORIGIN, AUTH_RATE_LIMIT_HMAC_KEY, and both runtime credentials remain unprovisioned/unapplied in Neon. No live OAuth, role-isolation, or cross-tenant database integration tests have been run.


### Stock movement ledger schema alignment — 2027-01-02

- Source audit found both Retail Checkout and Restaurant recipe FIFO insert into `public.stock_movements`, but migration 005 did not create that table and no migration 006–010 created it.
- Added additive migration 011 with tenant-scoped product/warehouse foreign keys, numeric quantity/cost constraints, and a tenant-scoped unique idempotency key. This enforces one movement row per tenant/idempotency key at the database layer.
- Migration 011 is committed but NOT applied. No Neon SQL was executed. Before applying, inspect the target database catalog for an existing `public.stock_movements` table and reconcile any schema differences; `CREATE TABLE IF NOT EXISTS` does not retrofit constraints onto an existing table.
- No historical movement backfill is included. This migration creates the ledger table only and does not change inventory balances or batches.
- Retail checkout and Restaurant settlement still require exact-HEAD CI and synthetic Neon transaction tests, including duplicate idempotency-key rollback and concurrent FIFO deduction.


### Retail / Restaurant FIFO lock ordering — 2027-01-02

- Retail checkout now sorts the stock-processing product set by product ID and acquires all relevant product row locks before entering FIFO batch and inventory-balance deductions. The original cart order remains the basis for request totals and replay comparison.
- Restaurant settlement now discovers all active recipe ingredient products for the order and acquires their product row locks in product-ID order before recipe FIFO consumption.
- Both checkout paths therefore use a common product-first lock protocol for overlapping inventory products, reducing cross-flow deadlock risk before FIFO batch/balance locks are taken.
- This is source-level lock-order hardening only. It is not proof of deadlock freedom: other inventory writers (purchase receiving, adjustments, refunds, transfers) must be audited for the same lock protocol, and concurrent synthetic two-transaction tests against Neon remain required.
- No Neon SQL, migration, inventory write, or production deployment was performed.

### Inventory writer coverage audit — 2027-01-02
- Reviewed the complete current `src/server` tree and the mounted Retail and Restaurant routers at this branch HEAD.
- The only implemented stock-decrement paths found are Retail Checkout and Restaurant recipe FIFO consumption during settlement. Both write negative `sale` movements to `public.stock_movements`.
- No server-side purchase receiving, refund processing/stock return, stock adjustment, or warehouse transfer writer route/service is currently present. Inventory batch `source_type` values in migration 005 do not imply those workflows are implemented.
- These workflows remain out of the current stock-writer lock-order audit scope until implemented. Before any is added, it must use tenant-scoped transactions, atomic batch/balance/ledger updates, idempotency, and the same globally stable product-first lock ordering; transfer operations must also define a consistent source/destination warehouse lock order.
- Latest exact-HEAD CI for `07f94761f1413d10ce5fa91f9113f1e3b023d205` passed: Staging branch checks (PR), App checks (PR), and Staging branch checks (push). This does not replace live Neon concurrency or RLS tests.


### Restaurant recipe quantity precision — 2027-01-02
- Source audit found recipe ingredient consumption calculated as a floating-point ratio even though inventory batches, balances and stock movement quantities are stored at three decimal places. A ratio such as 1 ÷ 3 could therefore be deducted using an unrounded JavaScript value while PostgreSQL independently rounds each persisted numeric value.
- Added exact integer-thousandths arithmetic with positive half-up rounding to the inventory precision. Settlement consumption and the recipe estimate now share the same calculation; values that round below 0.001 are rejected instead of silently consuming zero stock.
- Added focused unit tests for repeating ratios, half-up rounding, below-precision values and invalid precision.
- This is a source-level correction. It has not been tested against live Neon numeric columns or concurrent transactions; exact-HEAD CI is still required. No migration or Neon SQL was executed.

### Stock movement ledger RLS / runtime privilege correction — 2027-01-02
- Follow-up review found migration 011 created `public.stock_movements` after migration 008's one-time runtime grant loop, so the new table would not inherit `pos_neon_app` privileges. Migration 005's RLS policy loop also predates this table.
- Updated migration 011 to enable and FORCE RLS, install the same tenant GUC isolation policy used by the core tenant tables, revoke PUBLIC access, and grant the business runtime role only SELECT and INSERT. UPDATE/DELETE/TRUNCATE and other table privileges are explicitly revoked from `pos_neon_app`.
- This remains an unapplied migration. Before application, verify the existing table catalog, role existence and grants in the target database; no Neon SQL or migration was executed as part of this source change.
- Code review also confirms both current stock-decrement paths write batch changes, balance changes, movement rows and sale/payment/order updates inside the same business transaction wrapper. A movement unique-key violation therefore causes the business transaction to roll back. This is a source-level conclusion only; no live Neon rollback or concurrency test has been run.
- Retail movement keys are tenant-scoped and derived from the checkout key plus deterministic product-processing index/product ID. Restaurant movement keys include the order, order-item and ingredient identity. Existing sale/order replay checks occur before stock deduction and return without inserting a second movement.
- Remaining verification: exact-HEAD CI, synthetic database tests for duplicate movement key rollback and concurrent Retail/Restaurant FIFO overlap, and catalog verification before applying migration 011.

### Retail stock movement traceability — 2027-01-02
- Retail FIFO movement inserts now populate `stock_movements.ref_no` with the checkout invoice number, matching the ledger's intended human-auditable reference field. The tenant-scoped idempotency key remains the machine replay guard.
- This change is source-only and has not been exercised against Neon. The stock movement migration remains unapplied.

### Recipe mutation / settlement product-lock ordering — 2027-01-02
- Follow-up deadlock review found recipe save previously locked the menu parent first and then ingredient products in caller-provided order, while settlement pre-locks all ingredient products in sorted product-ID order. For products that can serve as both menu and ingredient, this allowed an avoidable inconsistent lock-order pattern.
- Recipe save now collects the parent and all ingredient product IDs, deduplicates and sorts them, then acquires the complete set with one ordered `FOR UPDATE` query before recipe-row mutation. Validation uses the locked product rows. This aligns product lock ordering with Retail checkout and Restaurant settlement.
- This reduces one identified source-level lock-order inversion; it does not prove global deadlock freedom. Any future inventory or recipe writer must follow the same product-first, sorted-ID protocol, and concurrent transaction tests against a disposable database are still required.

### Migration 011 atomicity — 2027-01-02
- Wrapped the complete stock movement ledger table, indexes, RLS policy and runtime grants in one explicit transaction. If any DDL or privilege statement fails, the migration should roll back as a unit rather than leave a partially secured ledger.
- This remains a source-only migration change; it has not been applied to Neon.

### Stock movement runtime privilege integration coverage — 2027-01-02
- Extended the explicitly opt-in Neon runtime-role integration suite to include `stock_movements` in the auth/business table isolation matrix.
- Added assertions that `pos_neon_app` has SELECT and INSERT on the ledger but does not have UPDATE, DELETE or TRUNCATE. The test is skipped by default and requires the dedicated synthetic staging Neon integration opt-in; it has not been run against a live database in this work session.

### Serialize recipe mutation with restaurant settlement — 2027-01-02
- A deeper race review found that settlement pre-locked current recipe ingredient products but not the menu parent products. A recipe save could therefore change the recipe between settlement's product-lock discovery and the helper's recipe read.
- Settlement now pre-locks the complete set of menu parent products plus current recipe ingredient products, deduplicated by the SQL result and ordered globally by product ID, before reading/consuming recipes. Recipe save locks its parent + ingredient product set in the same global order.
- This makes recipe replacement/creation serialize against settlement at the product-lock boundary and closes the identified source-level gap. It still requires a disposable-database concurrency test; no live Neon transaction test was run.

### Stock movement tenant-context integration coverage — 2027-01-02
- Added an opt-in integration assertion that the business runtime role sees zero stock movement rows when no transaction-local tenant context is set. This complements the catalog ENABLE/FORCE RLS check and the ledger-specific SELECT/INSERT-only privilege assertions.
- Live tenant A/B ledger-row isolation still requires dedicated synthetic movement fixtures in a disposable Neon database; no live Neon test was run.

### Preserve stock movement append-only grants when runtime role migration is reapplied — 2027-01-02
- Audit found migration 008's dynamic table-grant loop would include `stock_movements` if migration 008 were ever reapplied after migration 011, potentially restoring UPDATE and DELETE to `pos_neon_app`.
- Added `stock_movements` to migration 008's exclusion list. Migration 011 remains the explicit source of SELECT/INSERT-only ledger grants and revokes UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER.
- This is a source-level migration-order hardening only. No migration was executed against Neon; inspect existing role/table privileges before any future apply.


### Disposable Neon verification — 2027-01-02

- Created Neon branch `pos-neon-synthetic-rls-test-20270102` (`br-royal-night-bs94o1c0`) as a schema-only branch of the standalone POS project. It contains no copied tenant, product, sale, or stock-movement rows; the initial row-count check returned zero for those tables. All following database changes and synthetic fixtures were confined to this branch.
- The existing schema already contained `public.stock_movements`, but it lacked tenant-scoped tenant/product/warehouse foreign keys and did not enforce the application's 3-decimal quantity / 2-decimal cost precision. Migration 011 now adds guarded constraints to retrofit an existing table and intentionally fails if pre-existing rows violate those integrity rules.
- Neon role provisioning rejected SQL attempts to change SUPERUSER attributes. Migrations 008/010 were revised to require roles provisioned through Neon Console/API as restricted roles, validate their unsafe flags, set NOINHERIT, and revoke broad current/default grants before explicit table/sequence grants.
- The dedicated auth role previously received broad default read/write grants from Neon role provisioning. Migration 010 now revokes all current and future business-table/sequence grants before granting only auth operations.
- Enabled and FORCEd RLS on `tenant_memberships` and `auth_audit_events`. Membership reads and audit inserts are scoped to a transaction-local `app.current_user_id` set from a verified principal; the auth middleware, OAuth callback, and protected transaction path now set that context before those operations.
- Applied migrations 006–011 only to the schema-only synthetic branch and created two synthetic tenants, products, warehouses, one membership, and two stock-movement rows. Manual database checks passed for restricted role flags, no-context default deny, Tenant A/B product and movement isolation, cross-tenant product insert rejection, tenant-safe stock movement foreign-key rejection, duplicate movement idempotency rejection, append-only movement privileges, auth/business privilege separation, and RLS ENABLE/FORCE coverage.
- No SQL, migration, role change, or synthetic data was applied to the Neon default branch. No GitHub main change, PR merge, or production deployment occurred.
- Remaining verification: exact-HEAD CI after the latest migration/auth-context changes; run the repository's full opt-in Node integration suite against the synthetic branch using dedicated test connection strings; and perform deterministic two-session advisory-lock / session-revocation concurrency tests. Manual MCP SQL checks do not replace those full integration/concurrency tests.

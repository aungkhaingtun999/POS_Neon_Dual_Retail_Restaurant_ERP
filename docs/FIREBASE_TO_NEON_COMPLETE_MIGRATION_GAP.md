# Firebase to Neon Complete Domain Migration Gap

**Baseline:** 2027-01-02  
**Source repository:** `aungkhaingtun999/POS_Firebase_Backup`  
**Source ref audited:** `62fbf72038d03af2402e3a5cdf0575551fc7f42e`  
**Target repository:** `aungkhaingtun999/POS_Neon_Dual_Retail_Restaurant_ERP`  
**Target base:** `feat/neon-pos-ui-migration-20270101` at `0ce5bf45d7aff19ee43310e71e77574f1ca2b246`

## Non-negotiable boundaries

- The Firebase source repository and its `main` branch are read-only. Do not edit, delete, rename, or deploy it.
- The Neon target is a separate application. Do not add Firebase SDK/runtime dependencies to the target.
- Do not merge to target `main`, deploy, or apply SQL migrations without explicit authorization and completed verification.
- Use only synthetic tenants, products, sales, orders, and payment fixtures in tests.
- Preserve business behavior and security invariants, not Firestore implementation details.
- Keep secrets out of Git. Do not use the Neon owner role as an application runtime identity.
- Preserve the existing Neon feature branch and PR #1; this migration work is isolated on this branch.

## Repository inventory

At the audited source commit, the recursive Git tree contains 285 blob files. The target feature branch contained 83 blob files at the comparison point. 276 source paths did not have an identical path in the target. This is a path-level gap indicator only: it is not proof that all 276 features are absent, because some may have been renamed, consolidated, or intentionally replaced.

The source tree includes application views, components, services, Firebase adapters, offline/sync modules, security modules, tests, SQL specifications, workflow files, and static assets. The target is a smaller React/Express/PostgreSQL foundation and its own README explicitly says wholesale migration is not complete.

## Verified source domains and target gaps

| Domain | Source implementation | Target state observed | Migration requirement |
|---|---|---|---|
| Core ERP catalog, customer, supplier, warehouse, checkout, stock, refunds | `src/services/erpService.ts` | Retail catalog and checkout services exist; no full parity established | Port each operation to tenant-scoped PostgreSQL transactions; retain stock/FIFO/refund invariants |
| Advanced ERP, pricing, expenses, shifts, bulk imports, backup | `src/services/erpAdvancedService.ts` | No equivalent full service established | Port pricing, expenses, shift lifecycle, imports, and safe backup/restore separately |
| Purchase orders and maker-checker | `src/services/purchaseOrderService.ts`, `src/components/po/*`, `src/views/PurchasesView.tsx`, source migration 003 | Additive target migration 012 and server-side draft/list/submit/approve/reject/return API now committed on this PR branch; no receive/posting UI or service yet | Complete receive-check and atomic receipt, UI, GRN/payment/AP integration, maker-checker override and synthetic transaction tests; no stock on draft |
| Warehouse stock transfers | `src/services/stockTransferService.ts`, `src/views/StockTransfersView.tsx`, source migration 004 | Target transfer service/router/schema not found | Implement dispatch/receive/cancel with source/destination locks, FIFO lot-cost snapshots, discrepancy controls, and append-only movements |
| Approval governance | `src/services/approvalService.ts`, `src/views/ApprovalsView.tsx` | Auth foundation exists; business approval workflow parity not established | Port policy, PIN verification, maker-checker, approval execution and immutable audit |
| SaaS tenant lifecycle and licensing | `src/services/saasService.ts` | OAuth/membership authorization foundation exists; complete tenant lifecycle/billing parity not established | Port signup approval, tenant/license lifecycle, deletion/re-registration isolation, renewal and audit using server authority |
| Dynamic pricing and platform ledger | `src/services/dynamicPricingService.ts`, `src/lib/dynamicPricing.ts`, source migration 002 | Target SaaS pricing ledger parity not established | Port immutable plan versions, negotiated prices, coupons, price snapshots/notices, double-entry ledger and credit notes; review source RLS before adapting |
| Refunds | `src/lib/refund.ts`, `processRefund` in `erpService.ts`, `tests/refund-safety.test.ts` | Retail checkout exists; complete refund API/workflow not found | Idempotent partial/full refunds, sold-quantity ceiling, atomic payment/restock/ledger/audit; duplicate and concurrency tests |
| Accounting and reconciliation | `src/lib/accounting.ts`, `src/components/AccountingReconciliationPanel.tsx`, `docs/accounting-ledger-sql.sql` | Core accounting parity not established | Double-entry posting, balanced journals, reversal-only corrections, reconciliation and tenant isolation |
| Restaurant | `src/lib/restaurant.ts`, restaurant views/components/services | Restaurant services and routes exist | Compare menu, table state, QR ordering, KDS, bulk import, recipe, modifiers, discounts, settlement, and replay behavior individually |
| Offline-first and sync | `src/lib/offlineQueue.ts`, `src/lib/offlineStockCache.ts`, `src/lib/syncManager.ts`, `src/lib/syncConflicts.ts` | No complete target offline queue/sync parity established | Durable local queue, idempotent replay, conflict resolution, stale-tenant cache invalidation and safe offline policy |
| Payments | `src/lib/payments/*`, `src/components/PaymentGatewayModal.tsx` | Manual payment validation exists; live gateway integration not established | Port provider contracts/webhook signature validation and payment state machine; do not claim KPay/Wave Money live integration without credentials and end-to-end tests |
| Reports and analytics | `src/views/ReportsView.tsx`, `src/lib/sales-analytics.ts`, report panels | Target reporting parity not established | Port report calculations, date/currency semantics, export, and tenant-safe aggregate queries |
| Security/session | `src/lib/rbac.ts`, `src/lib/sessionPolicy.ts`, tenant/security modules and tests | New server-side OAuth/session/RLS foundation exists | Map every source permission, owner action, staff role, session expiry/revocation, audit, and tenant isolation to server enforcement |
| Assets/PWA | `public/*`, `src/assets/*`, PWA components | Partial or absent | Copy only assets actually referenced by migrated UI; regenerate PWA configuration for target, do not copy Firebase build output |
| Desktop/LAN | `electron/*`, `electron/lanHostServer.cjs` | Not in current migration scope | Defer; no Windows EXE packaging unless explicitly requested |

## Required migration sequence

1. **Foundation and contract inventory:** finish source-to-target mapping; document each public service operation, input/output, Firestore collection/document contract, role requirement, transaction boundary, idempotency key, audit event, and test.
2. **Schema prerequisites:** additive PostgreSQL migrations for missing entities; composite tenant-safe foreign keys; ENABLE + FORCE RLS; explicit runtime grants; append-only ledger rules. Reconcile existing target tables before adding or altering them.
3. **Inventory writers:** implement purchase receiving, stock adjustments, refunds/restocks, and transfers using one global product-first sorted lock protocol; update batches, balances, stock movements, and business documents in one transaction.
4. **Business workflows:** purchasing, maker-checker approvals, SaaS lifecycle/billing, accounting, reporting, restaurant parity, and import/export.
5. **UI migration:** port source views/components against target API contracts. Keep Firebase adapters out of target.
6. **Offline/sync:** add durable queue and conflict-safe replay only after server idempotency and tenant revocation semantics are complete.
7. **Verification:** port source tests to target behavior; run typecheck, lint, build, unit tests, synthetic database integration tests, cross-tenant negative tests, duplicate/idempotency tests, and two-session concurrency tests.
8. **Release gate:** verify exact HEAD CI and Neon staging; no production deployment or PR merge until separately authorized.

## P0 acceptance invariants

- No cross-tenant reads or writes, including nested records, audit, reports, and background jobs.
- No stock change on PO draft, unapproved transfer, or failed/duplicate transaction.
- Sale, refund, purchase receipt, transfer, stock batch, balance, and movement ledger updates are atomic.
- Replayed requests with the same idempotency key and same payload return the original result; same key with a different payload are rejected.
- Refund totals never exceed refundable sold quantity/value; concurrent refund requests cannot over-refund.
- Maker and checker must be different unless a documented, authorized override is recorded.
- Stock movement and financial ledgers are append-only; corrections use reversals/compensating entries.
- Deleted/suspended tenant sessions and cached workspaces cannot regain access.
- Monetary calculations persist exactly 2 decimal places with half-up rounding; inventory quantities use the documented 3-decimal precision.
- Tests use synthetic data only. No real customer sale/invoice may be used for testing.

## Current blockers / not yet claimed

- This document is a migration inventory and execution contract, not evidence that the listed features have been ported.
- The target currently lacks a verified full parity implementation for PO receiving, stock transfers, refund processing, accounting/reconciliation, offline sync, and SaaS billing.
- Neon migrations 006–011 and auth/runtime setup have prior staging work recorded in `docs/MIGRATION_PLAN.md`; confirm exact current branch HEAD and CI before relying on any previous pass statement.
- Do not apply source migrations 002–004 unchanged. They require reconciliation with target migrations, existing `stock_movements`, RLS GUC conventions, role grants, constraints, and current service SQL.
- No migration SQL is applied by this document.

# POS Neon Dual Retail & Restaurant ERP

A separate Neon PostgreSQL edition of the POS platform. The original Firebase repository remains independent and is not modified.

## Target modules

- Retail POS, barcode, pricing, discounts and tax
- Restaurant POS, table management, kitchen display system (KDS), recipes and QR ordering
- Products, inventory, FIFO costing, purchasing and stock transfers
- Sales, refunds, accounting ledger and reconciliation
- Multi-branch / multi-tenant access control
- SaaS billing, commissions, reporting and backup / restore

## Architecture

- Frontend: React + TypeScript + Vite
- Backend: Node.js + Express
- Database: Neon PostgreSQL via the `pg` driver
- Tenant isolation: PostgreSQL Row-Level Security (RLS), transaction-scoped tenant context, and server-side authorization
- Secrets: server-side environment variables only; never commit `.env`

## Local setup

1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` to the Neon connection string for the dedicated POS Neon project.
3. Install dependencies with `npm install`.
4. Run `npm run dev`.
5. Check `GET /api/health/db` to verify the database connection.

## Current backend foundation

- Tenant-scoped retail catalog and atomic checkout with FIFO batch consumption.
- Restaurant table listing and safe table-state management.
- Restaurant order creation and KDS item transitions / queue listing.
- Recipe management, ingredient consumption estimates, and transaction-scoped FIFO ingredient deduction.
- Restaurant settlement records sales and payments, consumes recipe ingredients, and releases the associated table in one transaction.
- These service functions are not exposed as public API routes yet; trusted server authentication and authorization must be integrated first.

## Migration status

This repository is a separate Neon-target foundation. The Firebase source application has not yet been copied wholesale or declared converted. Retail and restaurant screens, domain services, security controls, tests and assets must be migrated in controlled batches, replacing Firestore operations with PostgreSQL repositories and preserving business behavior. Do not connect this repository to Firebase.

## Safety

- Do not use production credentials or real customer data for tests.
- Keep tenant scope enforced on the server and in PostgreSQL RLS.
- Use synthetic test tenants and test sales.
- Do not deploy until migrations, tests, security review and configuration are verified.

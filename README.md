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

## Run the application locally

1. Use Node.js 22 or newer.
2. Copy `.env.example` to `.env`.
3. In the Neon Console, open the dedicated POS Neon project and copy the connection string for database `pos_firebase_backup` and role `pos_backup_owner`. Put it in `DATABASE_URL` in the local `.env` file. Never commit `.env` or paste the connection string into source code.
4. Install dependencies with `npm install`.
5. Start the combined React + Express application with `npm run dev`.
6. Open `http://localhost:3000`. The landing dashboard checks `GET /api/health/db` and reports both Neon connectivity and required POS schema readiness.
7. For a production build, run `npm run build`, then start with `NODE_ENV=production npm start`.

The app and API run in one Express process. The Vite development middleware serves the React UI in development; the same server serves `dist/` in production. The application cannot connect until a valid Neon `DATABASE_URL` is configured in the runtime environment.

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

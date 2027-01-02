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
- Business and authentication use separate least-privilege Neon roles
- Secrets: server-side environment variables only; never commit `.env`

## Run the application locally

### 1. Use the isolated Neon branch

The dedicated Neon project is `pos-firebase-backup-standalone` in Singapore (AWS ap-southeast-1). For local integration, use the isolated schema-only branch:

- Branch: `local-run-neon-integration-20270102`
- Database: `pos_firebase_backup`
- Do not use the Neon project's `main` branch for local experiments.
- Do not use the owner / backup role in the application runtime.

In Neon Console, select this project and branch, then copy two separate connection strings:

- Role `pos_neon_app` → `DATABASE_URL`
- Role `pos_neon_auth` → `AUTH_DATABASE_URL`

Both runtime roles are restricted: no superuser, no BYPASSRLS, no role creation, no database creation, no replication, no inheritance, no public-schema CREATE privilege, and no application table ownership. Keep the two connection strings server-side and never commit or paste them into source files.

### 2. Configure local environment

From the repository root, copy `.env.example` to `.env`. Set at least:

```dotenv
DATABASE_URL=postgresql://...pos_neon_app...
AUTH_DATABASE_URL=postgresql://...pos_neon_auth...
NODE_ENV=development
PORT=3000
APP_ORIGIN=http://localhost:3000
PG_SSL_REJECT_UNAUTHORIZED=1
```

Use the exact connection strings copied from the isolated Neon branch. Do not put database credentials in any `VITE_*` variable. Leave Google OAuth and Platform Owner bootstrap variables unset until the OAuth client and verified owner identity have been configured.

### 3. Install and start

Use Node.js 22 or newer, then run:

```powershell
npm install
npm run lint
npm test
npm run build
npm run dev
```

Open `http://localhost:3000`. Verify the database health endpoint:

```powershell
Invoke-RestMethod http://localhost:3000/api/health/db
```

A successful response must report `ok: true`, `connected: true`, and `schemaReady: true`. The app and API run in one Express process. Vite middleware serves the React UI in development; the same server serves `dist/` in production.

**Important:** the optional `VERIFY_DATABASE_ROLES=1` check verifies all three identities: `pos_neon_app`, `pos_neon_auth`, and `pos_neon_provisioner`. The third identity is used only for App Owner tenant provisioning and requires `PROVISIONING_DATABASE_URL`, an out-of-band restricted `pos_neon_provisioner` login, and the reviewed provisioning-role setup in migrations 014–017. Those migrations and the provisioner role are not part of the basic Local Run setup yet. Until that setup is explicitly completed on the isolated branch, leave `VERIFY_DATABASE_ROLES` unset; normal development startup uses the app and auth URLs only. Never use the database owner credential as a workaround.

## Current backend foundation

- Tenant-scoped retail catalog and atomic checkout with FIFO batch consumption.
- Restaurant table listing, order creation, KDS item transitions and queue listing.
- Recipe management, ingredient consumption estimates, and transaction-scoped FIFO ingredient deduction.
- Restaurant settlement records sales and payments, consumes recipe ingredients, and releases the associated table in one transaction.
- Google OAuth/session authentication and server-side tenant authorization are implemented as a backend foundation.
- Purchasing order draft, submit, approve, reject and return APIs are being migrated; receiving and stock posting are not yet complete.
- The UI and remaining Firebase business domains are not yet fully migrated. A successful local startup does not mean feature parity is complete.

## Migration status

This repository is a separate Neon-target application. The Firebase source application remains unchanged and is the reference for domain behavior and UI parity. The migration is incomplete until all required screens, services, workflows, assets, offline/sync behavior, accounting, payments, reporting and security controls are migrated and verified. Firestore calls must be replaced with PostgreSQL repositories; do not connect this repository to Firebase.

## Safety

- Use the isolated Neon branch for local development; keep Neon `main` untouched.
- Do not use production credentials or real customer data for tests.
- Use synthetic test tenants and test sales only.
- Keep tenant scope enforced on the server and in PostgreSQL RLS.
- Do not deploy or merge until migrations, tests, security review and configuration are verified.

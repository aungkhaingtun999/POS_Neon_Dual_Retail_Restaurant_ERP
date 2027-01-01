import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { acquireUserAuthorizationLock, authorizationLockKey } from '../auth/authorizationLock.ts';

const enabled = process.env.NEON_RLS_INTEGRATION_TEST === '1';
const databaseUrl = process.env.TEST_DATABASE_URL;
const authDatabaseUrl = process.env.TEST_AUTH_DATABASE_URL;
const expectedDatabaseName = process.env.TEST_DATABASE_NAME;
const tenantA = process.env.TEST_TENANT_A_ID;
const tenantB = process.env.TEST_TENANT_B_ID;
const productA = process.env.TEST_PRODUCT_A_ID;
const productB = process.env.TEST_PRODUCT_B_ID;
const authUserId = process.env.TEST_AUTH_USER_ID;
const authSessionTokenHash = process.env.TEST_AUTH_SESSION_TOKEN_HASH;
const authLockFixtureConfigured = Boolean(authUserId && authSessionTokenHash && /^[a-f0-9]{64}$/i.test(authSessionTokenHash));
const configured = Boolean(databaseUrl && authDatabaseUrl && expectedDatabaseName && tenantA && tenantB && productA && productB);
if (enabled && process.env.NODE_ENV === 'production') {
  throw new Error('Neon RLS integration tests are forbidden when NODE_ENV=production.');
}
if (enabled && !configured) {
  throw new Error('Integration test opt-in requires TEST_DATABASE_URL, TEST_AUTH_DATABASE_URL, TEST_DATABASE_NAME and synthetic tenant/product fixture IDs.');
}
const ssl = { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== '0' };

test('Neon runtime role and tenant isolation (explicit synthetic staging opt-in only)', { skip: !enabled ? 'Set NEON_RLS_INTEGRATION_TEST=1 only in a dedicated synthetic staging test environment.' : false }, async (t) => {
  const business = new Pool({ connectionString: databaseUrl, ssl, max: 2, application_name: 'pos-neon-role-isolation-test-business' });
  const auth = new Pool({ connectionString: authDatabaseUrl, ssl, max: 2, application_name: 'pos-neon-role-isolation-test-auth' });

  try {
    await t.test('both connections use the exact restricted runtime identities', async () => {
      const businessRole = await business.query(
        `SELECT current_database() AS database_name, current_user AS role, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
                r.rolcreatedb, r.rolreplication, r.rolinherit, r.rolcanlogin,
                has_schema_privilege(current_user,'public','CREATE') AS can_create,
                EXISTS (SELECT 1 FROM pg_roles x WHERE x.oid<>r.oid AND pg_has_role(r.oid,x.oid,'MEMBER')) AS has_membership
           FROM pg_roles r WHERE r.rolname=current_user`,
      );
      const authRole = await auth.query(
        `SELECT current_database() AS database_name, current_user AS role, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
                r.rolcreatedb, r.rolreplication, r.rolinherit, r.rolcanlogin,
                has_schema_privilege(current_user,'public','CREATE') AS can_create,
                EXISTS (SELECT 1 FROM pg_roles x WHERE x.oid<>r.oid AND pg_has_role(r.oid,x.oid,'MEMBER')) AS has_membership
           FROM pg_roles r WHERE r.rolname=current_user`,
      );
      for (const [row, expected] of [[businessRole.rows[0], 'pos_neon_app'], [authRole.rows[0], 'pos_neon_auth']] as const) {
        assert.ok(row, 'connected role must exist');
        assert.equal(row.database_name, expectedDatabaseName, 'connection must point to the explicitly named synthetic test database');
        assert.equal(row.role, expected);
        for (const flag of ['rolsuper','rolbypassrls','rolcreaterole','rolcreatedb','rolreplication','rolinherit','can_create','has_membership'] as const) {
          assert.equal(row[flag], false, `${expected} must not have ${flag}`);
        }
        assert.equal(row.rolcanlogin, true);
      }
    });

    await t.test('business runtime has only the required transaction advisory-lock privilege', async () => {
      const result = await business.query(
        "SELECT has_function_privilege(current_user,'pg_catalog.pg_advisory_xact_lock(bigint)','EXECUTE') AS can_lock",
      );
      assert.equal(result.rows[0].can_lock, true, 'business runtime must be able to acquire the transaction-scoped user lock');
    });

    await t.test('per-user transaction advisory lock serializes concurrent business operations', async () => {
      const syntheticUserId = `neon-race-test:${tenantA}`;
      const lockKey = authorizationLockKey(syntheticUserId);
      const first = await business.connect();
      const second = await business.connect();
      try {
        await first.query('BEGIN');
        await acquireUserAuthorizationLock(first, syntheticUserId);
        await second.query('BEGIN');
        const blocked = await second.query(
          'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
          [lockKey],
        );
        assert.equal(blocked.rows[0].acquired, false, 'second transaction must not acquire a lock already held for the same user');
        await first.query('COMMIT');
        const acquired = await second.query(
          'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
          [lockKey],
        );
        assert.equal(acquired.rows[0].acquired, true, 'second transaction can acquire the lock after first commit');
        await second.query('ROLLBACK');
      } catch (error) {
        await first.query('ROLLBACK').catch(() => undefined);
        await second.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        first.release();
        second.release();
      }
    });

    await t.test('protected auth session row lock blocks a concurrent revocation update', {
      skip: !authLockFixtureConfigured
        ? 'Set TEST_AUTH_USER_ID and TEST_AUTH_SESSION_TOKEN_HASH for a pre-created synthetic active session fixture.'
        : false,
    }, async () => {
      const holder = await auth.connect();
      const revoker = await auth.connect();
      try {
        await holder.query('BEGIN');
        const locked = await holder.query(
          `SELECT id
             FROM public.auth_sessions
            WHERE user_id=$1 AND session_token_hash=$2
              AND revoked_at IS NULL AND expires_at > now()
            FOR SHARE`,
          [authUserId, authSessionTokenHash],
        );
        assert.equal(locked.rowCount, 1, 'the configured synthetic session must exist, be active, and be unexpired');

        await revoker.query('BEGIN');
        await revoker.query("SET LOCAL lock_timeout = '250ms'");
        let blockedByRowLock = false;
        try {
          await revoker.query(
            `UPDATE public.auth_sessions
                SET revoked_at=now()
              WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`,
            [locked.rows[0].id, authUserId],
          );
        } catch (error) {
          blockedByRowLock = (error as { code?: string }).code === '55P03';
        }
        assert.equal(blockedByRowLock, true, 'revocation UPDATE must wait behind the protected transaction session FOR SHARE lock');
        await revoker.query('ROLLBACK');
        await holder.query('COMMIT');
      } catch (error) {
        await revoker.query('ROLLBACK').catch(() => undefined);
        await holder.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        revoker.release();
        holder.release();
      }
    });

    await t.test('auth and business table privileges are isolated in both directions', async () => {
      const authTables = ['app_users','tenant_memberships','auth_sessions','auth_audit_events','platform_owner_authorizations','auth_oauth_transactions','auth_rate_limits'];
      const businessTables = ['tenants','products','sales','sale_items','sale_payments','inventory_batches','inventory_balances','stock_movements','kitchen_orders','kitchen_order_items'];
      for (const table of authTables) {
        const r = await business.query(
          'SELECT has_table_privilege(current_user,$1,\'SELECT\') OR has_table_privilege(current_user,$1,\'INSERT\') OR has_table_privilege(current_user,$1,\'UPDATE\') OR has_table_privilege(current_user,$1,\'DELETE\') AS has_access',
          [`public.${table}`],
        );
        assert.equal(r.rows[0].has_access, false, `business role must not access ${table}`);
      }
      for (const table of businessTables) {
        const r = await auth.query(
          'SELECT has_table_privilege(current_user,$1,\'SELECT\') OR has_table_privilege(current_user,$1,\'INSERT\') OR has_table_privilege(current_user,$1,\'UPDATE\') OR has_table_privilege(current_user,$1,\'DELETE\') AS has_access',
          [`public.${table}`],
        );
        assert.equal(r.rows[0].has_access, false, `auth role must not access ${table}`);
      }
    });

    await t.test('stock movement ledger grants only read/append to business runtime', async () => {
      const result = await business.query(
        `SELECT has_table_privilege(current_user,'public.stock_movements','SELECT') AS can_read,
                has_table_privilege(current_user,'public.stock_movements','INSERT') AS can_insert,
                has_table_privilege(current_user,'public.stock_movements','UPDATE') AS can_update,
                has_table_privilege(current_user,'public.stock_movements','DELETE') AS can_delete,
                has_table_privilege(current_user,'public.stock_movements','TRUNCATE') AS can_truncate`,
      );
      assert.equal(result.rows[0].can_read, true);
      assert.equal(result.rows[0].can_insert, true);
      assert.equal(result.rows[0].can_update, false);
      assert.equal(result.rows[0].can_delete, false);
      assert.equal(result.rows[0].can_truncate, false);
    });

    await t.test('tenant RLS hides all products without a tenant context', async () => {
      const result = await business.query(
        'SELECT id FROM public.products WHERE id = ANY($1::text[])',
        [[productA, productB]],
      );
      assert.equal(result.rowCount, 0, 'no tenant context must reveal no tenant-owned product');
    });

    await t.test('stock movement ledger is hidden without tenant context', async () => {
      const result = await business.query('SELECT id FROM public.stock_movements LIMIT 1');
      assert.equal(result.rowCount, 0, 'ledger rows must remain invisible without an explicit tenant context');
    });

    await t.test('tenant A can see its own fixture but cannot see tenant B fixture', async () => {
      const client = await business.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenantA]);
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA]);
        const own = await client.query('SELECT id,tenant_id FROM public.products WHERE id=$1 AND tenant_id=$2', [productA, tenantA]);
        const other = await client.query('SELECT id FROM public.products WHERE id=$1 AND tenant_id=$2', [productB, tenantB]);
        assert.equal(own.rowCount, 1, 'tenant A synthetic product fixture must exist and be visible');
        assert.equal(own.rows[0].tenant_id, tenantA);
        assert.equal(other.rowCount, 0, 'tenant A must not see tenant B product');
        await client.query('ROLLBACK');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });

    await t.test('tenant A cannot insert a product owned by tenant B', async () => {
      const client = await business.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenantA]);
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA]);
        let denied = false;
        try {
          await client.query(
            'INSERT INTO public.products(id,tenant_id,sku,name) VALUES($1,$2,$3,$4)',
            [`isolation-probe-${randomUUID()}`, tenantB, `ISOLATION-${randomUUID()}`, 'Synthetic RLS isolation probe'],
          );
        } catch (error) {
          denied = (error as { code?: string }).code === '42501';
        }
        assert.equal(denied, true, 'RLS WITH CHECK must reject cross-tenant insert');
        await client.query('ROLLBACK');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });

    await t.test('both synthetic fixtures are distinct and tenant B can see only its own product', async () => {
      assert.notEqual(tenantA, tenantB, 'synthetic tenant IDs must be different');
      assert.notEqual(productA, productB, 'synthetic product IDs must be different');
      const client = await business.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenantB]);
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantB]);
        const own = await client.query('SELECT id,tenant_id FROM public.products WHERE id=$1', [productB]);
        const other = await client.query('SELECT id FROM public.products WHERE id=$1', [productA]);
        assert.equal(own.rowCount, 1, 'tenant B synthetic product fixture must exist and be visible');
        assert.equal(own.rows[0].tenant_id, tenantB);
        assert.equal(other.rowCount, 0, 'tenant B must not see tenant A product');
        await client.query('ROLLBACK');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });

    await t.test('every tenant-owned public table has ENABLE and FORCE RLS', async () => {
      const result = await business.query(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relkind IN ('r','p')
            AND EXISTS (
              SELECT 1 FROM pg_attribute a
               WHERE a.attrelid=c.oid AND a.attname='tenant_id'
                 AND a.attnum>0 AND NOT a.attisdropped
            )
            AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
          ORDER BY c.relname`,
      );
      assert.deepEqual(result.rows, [], 'all tenant_id tables must enable and force RLS');
    });

    await t.test('runtime roles cannot execute public SECURITY DEFINER functions', async () => {
      for (const pool of [business, auth]) {
        const result = await pool.query(
          `SELECT p.oid::regprocedure::text AS function_name
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='public' AND p.prosecdef
              AND has_function_privilege(current_user,p.oid,'EXECUTE')`,
        );
        assert.deepEqual(result.rows, [], 'no executable public SECURITY DEFINER functions are allowed');
      }
    });

    await t.test('global chart of accounts is read-only for business runtime', async () => {
      const result = await business.query(
        `SELECT has_table_privilege(current_user,'public.gl_accounts','SELECT') AS can_read,
                has_table_privilege(current_user,'public.gl_accounts','INSERT') AS can_insert,
                has_table_privilege(current_user,'public.gl_accounts','UPDATE') AS can_update,
                has_table_privilege(current_user,'public.gl_accounts','DELETE') AS can_delete`,
      );
      assert.equal(result.rows[0].can_read, true);
      assert.equal(result.rows[0].can_insert, false);
      assert.equal(result.rows[0].can_update, false);
      assert.equal(result.rows[0].can_delete, false);
    });

    await t.test('transaction-local tenant context does not leak to the next transaction', async () => {
      const client = await business.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenantA]);
        await client.query('COMMIT');
        await client.query('BEGIN');
        const result = await client.query("SELECT current_setting('app.current_tenant_id',true) AS tenant_id");
        assert.ok(!result.rows[0].tenant_id, 'transaction-local tenant context must be cleared after commit');
        await client.query('ROLLBACK');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });
  } finally {
    await Promise.all([business.end(), auth.end()]);
  }
});

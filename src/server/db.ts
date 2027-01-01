import 'dotenv/config';
import { Pool, type PoolClient } from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required. Configure it in the server environment.');
}

const rejectUnauthorized = process.env.PG_SSL_REJECT_UNAUTHORIZED !== '0';

const poolOptions = {
  ssl: { rejectUnauthorized },
  max: Number(process.env.PG_POOL_MAX ?? 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
};

export const pool = new Pool({
  ...poolOptions,
  connectionString,
  application_name: 'pos-neon-business-runtime',
});

// Authentication uses a separate database identity. Never fall back to the
// business DATABASE_URL: that role must not have auth-table privileges.
const authConnectionString = process.env.AUTH_DATABASE_URL;
const authPool = authConnectionString
  ? new Pool({
      ...poolOptions,
      connectionString: authConnectionString,
      max: Number(process.env.AUTH_PG_POOL_MAX ?? 5),
      application_name: 'pos-neon-auth-runtime',
    })
  : null;

export function getAuthPool(): Pool {
  if (!authPool) {
    throw new Error('AUTH_DATABASE_URL is required for authentication operations.');
  }
  return authPool;
}

authPool?.on('error', (error) => {
  console.error('Unexpected idle authentication database client error:', error.message);
});

pool.on('error', (error) => {
  // Do not log connection strings or credentials.
  console.error('Unexpected idle PostgreSQL client error:', error.message);
});

export async function withTenantTransaction<T>(
  tenantId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!tenantId || tenantId.trim().length === 0) {
    throw new Error('A verified tenant ID is required.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Transaction-local context prevents tenant identity leaking through pooled sessions.
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    // Legacy policies in the current schema also reference app.tenant_id.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query("SELECT set_config('app.role', 'tenant_member', true)");
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs a request-scoped tenant query with both tenant GUC names used by
 * the current schema's RLS policies. This is defense-in-depth only:
 * the application DB role MUST have BYPASSRLS=false before production use.
 */
export async function withAuthorizedTenantTransaction<T>(
  tenantId: string,
  appRole: 'tenant_member' | 'tenant_owner' | 'platform_admin',
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!tenantId || tenantId.trim().length === 0) {
    throw new Error('A verified tenant ID is required.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.current_tenant_id', $1, true), set_config('app.tenant_id', $1, true), set_config('app.role', $2, true)",
      [tenantId, appRole],
    );
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}


/**
 * Verify the connected credentials are the intended non-owner runtime roles.
 * This is run at production startup after the required migrations are applied.
 */
export async function verifyRuntimeDatabaseRoles(): Promise<void> {
  const verify = async (
    runtimePool: Pool,
    expectedRole: 'pos_neon_app' | 'pos_neon_auth',
    requiredTable: string,
    forbiddenTable: string,
  ) => {
    const result = await runtimePool.query(
      `SELECT current_user AS role,
              r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolinherit,
              EXISTS (
                SELECT 1 FROM pg_tables t
                 WHERE t.schemaname='public' AND t.tableowner=current_user
              ) AS owns_public_table,
              has_table_privilege(current_user,$1,'SELECT') AS has_required_select,
              has_table_privilege(current_user,$2,'SELECT') AS has_forbidden_select,
              has_table_privilege(current_user,$2,'INSERT') AS has_forbidden_insert,
              has_table_privilege(current_user,$2,'UPDATE') AS has_forbidden_update,
              has_table_privilege(current_user,$2,'DELETE') AS has_forbidden_delete,
              has_sequence_privilege(current_user,'public.auth_audit_events_id_seq','USAGE') AS has_auth_sequence_usage
         FROM pg_roles r
        WHERE r.rolname=current_user`,
      [requiredTable, forbiddenTable],
    );
    const row = result.rows[0];
    if (!row
      || row.role !== expectedRole
      || row.rolsuper
      || row.rolbypassrls
      || row.rolcreaterole
      || row.rolinherit
      || row.owns_public_table
      || !row.has_required_select
      || row.has_forbidden_select
      || row.has_forbidden_insert
      || row.has_forbidden_update
      || row.has_forbidden_delete
      || (expectedRole === 'pos_neon_app' && row.has_auth_sequence_usage)
      || (expectedRole === 'pos_neon_auth' && !row.has_auth_sequence_usage)) {
      throw new Error(`Database runtime role verification failed for ${expectedRole}.`);
    }
  };

  await verify(pool, 'pos_neon_app', 'public.sales', 'public.app_users');
  await verify(getAuthPool(), 'pos_neon_auth', 'public.app_users', 'public.sales');
}

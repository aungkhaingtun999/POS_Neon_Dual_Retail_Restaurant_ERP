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
  ) => {
    const result = await runtimePool.query(
      `SELECT current_user AS role,
              r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,
              r.rolreplication,r.rolinherit,r.rolcanlogin,
              EXISTS (
                SELECT 1 FROM pg_roles inherited_role
                 WHERE inherited_role.oid <> r.oid
                   AND pg_has_role(r.oid,inherited_role.oid,'MEMBER')
              ) AS has_role_memberships,
              has_schema_privilege(current_user,'public','CREATE') AS can_create_in_public,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relowner=r.oid
              ) AS owns_public_relation,
              has_table_privilege(current_user,$1,'SELECT') AS has_required_select,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relkind IN ('r','p')
                   AND c.relname IN (
                     'app_users','tenant_memberships','auth_sessions',
                     'auth_audit_events','platform_owner_authorizations',
                     'auth_oauth_transactions','auth_rate_limits'
                   )
                   AND (
                     has_table_privilege(current_user,c.oid,'SELECT')
                     OR has_table_privilege(current_user,c.oid,'INSERT')
                     OR has_table_privilege(current_user,c.oid,'UPDATE')
                     OR has_table_privilege(current_user,c.oid,'DELETE')
                     OR has_table_privilege(current_user,c.oid,'TRUNCATE')
                     OR has_table_privilege(current_user,c.oid,'REFERENCES')
                     OR has_table_privilege(current_user,c.oid,'TRIGGER')
                   )
              ) AS has_any_auth_table_privilege,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relkind IN ('r','p')
                   AND c.relname NOT IN (
                     'app_users','tenant_memberships','auth_sessions',
                     'auth_audit_events','platform_owner_authorizations',
                     'auth_oauth_transactions','auth_rate_limits'
                   )
                   AND (
                     has_table_privilege(current_user,c.oid,'SELECT')
                     OR has_table_privilege(current_user,c.oid,'INSERT')
                     OR has_table_privilege(current_user,c.oid,'UPDATE')
                     OR has_table_privilege(current_user,c.oid,'DELETE')
                     OR has_table_privilege(current_user,c.oid,'TRUNCATE')
                     OR has_table_privilege(current_user,c.oid,'REFERENCES')
                     OR has_table_privilege(current_user,c.oid,'TRIGGER')
                   )
              ) AS has_any_business_table_privilege,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relkind='S'
                   AND c.relname <> 'auth_audit_events_id_seq'
                   AND (
                     has_sequence_privilege(current_user,c.oid,'USAGE')
                     OR has_sequence_privilege(current_user,c.oid,'SELECT')
                     OR has_sequence_privilege(current_user,c.oid,'UPDATE')
                   )
              ) AS has_any_business_sequence_privilege,
              has_sequence_privilege(current_user,'public.auth_audit_events_id_seq','USAGE') AS has_auth_sequence_usage
         FROM pg_roles r
        WHERE r.rolname=current_user`,
      [requiredTable],
    );
    const row = result.rows[0];
    const commonFailure = !row
      || row.role !== expectedRole
      || row.rolsuper
      || row.rolbypassrls
      || row.rolcreaterole
      || row.rolcreatedb
      || row.rolreplication
      || row.rolinherit
      || !row.rolcanlogin
      || row.has_role_memberships
      || row.can_create_in_public
      || row.owns_public_relation
      || !row.has_required_select;
    const isolationFailure = expectedRole === 'pos_neon_app'
      ? row?.has_any_auth_table_privilege || row?.has_auth_sequence_usage
      : row?.has_any_business_table_privilege
        || row?.has_any_business_sequence_privilege
        || !row?.has_auth_sequence_usage;
    if (commonFailure || isolationFailure) {
      throw new Error(`Database runtime role verification failed for ${expectedRole}.`);
    }
  };

  await verify(pool, 'pos_neon_app', 'public.sales');
  await verify(getAuthPool(), 'pos_neon_auth', 'public.app_users');
}

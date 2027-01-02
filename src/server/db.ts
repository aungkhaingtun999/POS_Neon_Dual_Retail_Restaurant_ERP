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

// Platform provisioning is isolated from ordinary tenant/business runtime.
// Never fall back to DATABASE_URL or AUTH_DATABASE_URL for this identity.
const provisioningConnectionString = process.env.PROVISIONING_DATABASE_URL;
const provisioningPool = provisioningConnectionString
  ? new Pool({
      ...poolOptions,
      connectionString: provisioningConnectionString,
      max: Number(process.env.PROVISIONING_PG_POOL_MAX ?? 2),
      application_name: 'pos-neon-provisioning-runtime',
    })
  : null;

export function getProvisioningPool(): Pool {
  if (!provisioningPool) {
    throw new Error('PROVISIONING_DATABASE_URL is required for App Owner tenant provisioning.');
  }
  return provisioningPool;
}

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

provisioningPool?.on('error', (error) => {
  console.error('Unexpected idle provisioning database client error:', error.message);
});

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
              has_function_privilege(current_user,'pg_catalog.pg_advisory_xact_lock(bigint)','EXECUTE') AS has_user_advisory_lock_execute,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relowner=r.oid
              ) AS owns_public_relation,
              EXISTS (
                SELECT 1
                  FROM pg_proc p
                  JOIN pg_namespace n ON n.oid=p.pronamespace
                 WHERE n.nspname='public'
                   AND p.prosecdef
                   AND has_function_privilege(current_user,p.oid,'EXECUTE')
              ) AS has_executable_security_definer_functions,
              has_table_privilege(current_user,$1,'SELECT') AS has_required_select,
              EXISTS (
                SELECT 1
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname='public' AND c.relkind IN ('r','p')
                   AND c.relname IN (
                     'app_users','tenant_memberships','auth_sessions',
                     'auth_audit_events','platform_owner_authorizations',
                     'auth_oauth_transactions','auth_rate_limits',
                     'platform_owner_provisioning_requests'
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
                     'auth_oauth_transactions','auth_rate_limits',
                     'platform_owner_provisioning_requests'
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
      || row.has_executable_security_definer_functions
      || !row.has_required_select;
    const isolationFailure = expectedRole === 'pos_neon_app'
      ? row?.has_any_auth_table_privilege || row?.has_auth_sequence_usage || !row?.has_user_advisory_lock_execute
      : row?.has_any_business_table_privilege
        || row?.has_any_business_sequence_privilege
        || !row?.has_auth_sequence_usage;
    if (commonFailure || isolationFailure) {
      throw new Error(`Database runtime role verification failed for ${expectedRole}.`);
    }
  };

  await verify(pool, 'pos_neon_app', 'public.sales');
  await verify(getAuthPool(), 'pos_neon_auth', 'public.app_users');

  const provisioner = await getProvisioningPool().query(
    `SELECT current_user AS role,
            r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,
            r.rolreplication,r.rolinherit,r.rolcanlogin,
            EXISTS (
              SELECT 1 FROM pg_auth_members m
               WHERE m.member=r.oid OR m.roleid=r.oid
            ) AS has_role_memberships,
            has_schema_privilege(current_user,'public','CREATE') AS can_create_in_public,
            EXISTS (
              SELECT 1 FROM pg_class c
               JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relowner=r.oid
            ) AS owns_public_relation,
            EXISTS (
              SELECT 1 FROM pg_proc p
               JOIN pg_namespace n ON n.oid=p.pronamespace
              WHERE n.nspname='public' AND p.prosecdef
                AND has_function_privilege(current_user,p.oid,'EXECUTE')
            ) AS has_executable_security_definer_functions,
            EXISTS (
              SELECT 1 FROM pg_class c
               JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relkind='S'
                AND (
                  has_sequence_privilege(current_user,c.oid,'USAGE')
                  OR has_sequence_privilege(current_user,c.oid,'SELECT')
                  OR has_sequence_privilege(current_user,c.oid,'UPDATE')
                )
            ) AS has_any_sequence_privileges,
            has_table_privilege(current_user,'public.tenants','SELECT') AS can_select_tenants,
            has_table_privilege(current_user,'public.tenants','INSERT') AS can_insert_tenants,
            has_table_privilege(current_user,'public.tenants','UPDATE') AS can_update_tenants,
            has_table_privilege(current_user,'public.tenants','DELETE') AS can_delete_tenants,
            has_table_privilege(current_user,'public.subscriptions','SELECT') AS can_select_subscriptions,
            has_table_privilege(current_user,'public.subscriptions','INSERT') AS can_insert_subscriptions,
            has_table_privilege(current_user,'public.subscriptions','UPDATE') AS can_update_subscriptions,
            has_table_privilege(current_user,'public.subscriptions','DELETE') AS can_delete_subscriptions,
            EXISTS (
              SELECT 1 FROM pg_class c
               JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relkind IN ('r','p')
                AND c.relname NOT IN ('tenants','subscriptions')
                AND (
                  has_table_privilege(current_user,c.oid,'SELECT')
                  OR has_table_privilege(current_user,c.oid,'INSERT')
                  OR has_table_privilege(current_user,c.oid,'UPDATE')
                  OR has_table_privilege(current_user,c.oid,'DELETE')
                  OR has_table_privilege(current_user,c.oid,'TRUNCATE')
                  OR has_table_privilege(current_user,c.oid,'REFERENCES')
                  OR has_table_privilege(current_user,c.oid,'TRIGGER')
                )
            ) AS has_other_table_privileges
       FROM pg_roles r
      WHERE r.rolname=current_user`,
  );
  const provisionerRole = provisioner.rows[0];
  if (!provisionerRole
    || provisionerRole.role !== 'pos_neon_provisioner'
    || provisionerRole.rolsuper
    || provisionerRole.rolbypassrls
    || provisionerRole.rolcreaterole
    || provisionerRole.rolcreatedb
    || provisionerRole.rolreplication
    || provisionerRole.rolinherit
    || !provisionerRole.rolcanlogin
    || provisionerRole.has_role_memberships
    || provisionerRole.can_create_in_public
    || provisionerRole.owns_public_relation
    || provisionerRole.has_executable_security_definer_functions
    || provisionerRole.has_any_sequence_privileges
    || !provisionerRole.can_select_tenants
    || !provisionerRole.can_insert_tenants
    || provisionerRole.can_update_tenants
    || provisionerRole.can_delete_tenants
    || !provisionerRole.can_select_subscriptions
    || !provisionerRole.can_insert_subscriptions
    || provisionerRole.can_update_subscriptions
    || provisionerRole.can_delete_subscriptions
    || provisionerRole.has_other_table_privileges) {
    throw new Error('Database runtime role verification failed for pos_neon_provisioner.');
  }
}

import type { AuthorizationPrincipal } from './auth/authorizationPrincipal.ts';
import { acquireUserAuthorizationLock } from './auth/authorizationLock.ts';
import { TENANT_OPERATION_ROLES, type TenantOperation } from './auth/tenantRoles.ts';
import { finishReadOnlyAuthorizationTransaction } from './auth/authorizationTransaction.ts';

export class TenantAuthorizationError extends Error {
  constructor(
    message: string,
    readonly statusCode: 401 | 403,
  ) {
    super(message);
    this.name = 'TenantAuthorizationError';
  }
}

/**
 * Run a tenant operation only while holding the per-user Business DB lock and
 * Auth DB row-share locks for the exact session, active user and membership.
 *
 * All authorization revocation writers must take the same Business advisory
 * lock before changing these Auth rows. Until those writers are coordinated,
 * this boundary must not be described as a complete global revocation protocol.
 */
export async function withAuthorizedTenantTransaction<T>(
  principal: AuthorizationPrincipal,
  tenantId: string,
  operation: TenantOperation,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!principal?.userId || !principal.sessionTokenHash || !tenantId) {
    throw new TenantAuthorizationError('A verified session and tenant are required.', 401);
  }

  const businessClient = await pool.connect();
  let authClient: PoolClient | null = null;
  let businessTransactionOpen = false;
  let authTransactionOpen = false;
  try {
    await businessClient.query('BEGIN');
    businessTransactionOpen = true;
    await acquireUserAuthorizationLock(businessClient, principal.userId);

    authClient = await getAuthPool().connect();
    await authClient.query('BEGIN');
    authTransactionOpen = true;
    // Auth RLS limits membership reads to this already verified principal.
    await authClient.query("SELECT set_config('app.current_user_id', $1, true)", [principal.userId]);
    const authorization = await authClient.query(
      `SELECT s.id AS session_id, u.id AS user_id, m.tenant_id, m.role
         FROM public.auth_sessions s
         JOIN public.app_users u ON u.id=s.user_id
         JOIN public.tenant_memberships m ON m.user_id=u.id
        WHERE s.session_token_hash=$1
          AND s.user_id=$2
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
          AND u.status='active'
          AND m.tenant_id=$3
          AND m.status='active'
          AND (SELECT count(*) FROM public.tenant_memberships active_m
                WHERE active_m.user_id=u.id AND active_m.status='active')=1
        FOR SHARE OF s,u,m`,
      [principal.sessionTokenHash, principal.userId, tenantId],
    );
    const membership = authorization.rows[0];
    if (!membership) {
      throw new TenantAuthorizationError('Session or tenant membership is no longer active.', 401);
    }
    const allowedRoles = TENANT_OPERATION_ROLES[operation];
    if (!allowedRoles.includes(membership.role)) {
      throw new TenantAuthorizationError('Tenant role is not permitted for this operation.', 403);
    }

    await businessClient.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    await businessClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await businessClient.query("SELECT set_config('app.role', 'tenant_member', true)");

    const tenantResult = await businessClient.query(
      `SELECT tenant_id,tier::text AS tier,status::text AS lifecycle,
              payment_status::text AS payment_status,
              trial_ends_at,grace_ends_at
         FROM public.tenants
        WHERE tenant_id=$1 AND status::text IN ('Active','Trial','Grace')
        FOR SHARE`,
      [tenantId],
    );
    const tenant = tenantResult.rows[0];
    if (!tenant) throw new TenantAuthorizationError('Tenant is suspended, deleted, or unavailable.', 403);

    const subscriptionResult = await businessClient.query(
      `SELECT current_period_end,trial_end,grace_end
         FROM public.subscriptions
        WHERE tenant_id=$1
        ORDER BY updated_at DESC,created_at DESC
        LIMIT 1
        FOR SHARE`,
      [tenantId],
    );
    const subscription = subscriptionResult.rows[0];
    const clock = await businessClient.query('SELECT now() AS database_now');
    const now = new Date(clock.rows[0].database_now).getTime();
    const future = (value: string | Date | null | undefined) =>
      value !== null && value !== undefined && new Date(value).getTime() > now;
    const entitled = (tenant.lifecycle === 'Active' && tenant.payment_status === 'Paid'
        && future(subscription?.current_period_end))
      || (tenant.lifecycle === 'Trial'
        && (future(tenant.trial_ends_at) || future(subscription?.trial_end)))
      || (tenant.lifecycle === 'Grace'
        && (future(tenant.grace_ends_at) || future(subscription?.grace_end)));
    if (!entitled) {
      throw new TenantAuthorizationError('Tenant subscription is not currently entitled to POS access.', 403);
    }

    const result = await work(businessClient);
    // Commit protected work while Auth rows are still share-locked. A concurrent
    // session/user/membership revocation therefore cannot pass this commit point.
    await businessClient.query('COMMIT');
    businessTransactionOpen = false;
    // The Auth transaction is read-only and exists only to hold row-share locks
    // through the Business COMMIT. Roll it back for cleanup; a cleanup failure
    // destroys the Auth connection but must not misreport committed work as failed.
    const authClientDestroyed = await finishReadOnlyAuthorizationTransaction(authClient);
    authTransactionOpen = false;
    if (authClientDestroyed) authClient = null;
    return result;
  } catch (error) {
    if (authTransactionOpen && authClient) await authClient.query('ROLLBACK').catch(() => undefined);
    if (businessTransactionOpen) await businessClient.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    authClient?.release();
    businessClient.release();
  }
}

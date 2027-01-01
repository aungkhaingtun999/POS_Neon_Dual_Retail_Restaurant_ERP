import 'dotenv/config';
import { Pool, type PoolClient } from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required. Configure it in the server environment.');
}

const rejectUnauthorized = process.env.PG_SSL_REJECT_UNAUTHORIZED !== '0';

export const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized },
  max: Number(process.env.PG_POOL_MAX ?? 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  application_name: 'pos-neon-dual-erp',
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

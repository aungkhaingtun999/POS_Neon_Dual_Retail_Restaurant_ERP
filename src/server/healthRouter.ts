import { Router } from 'express';
import { pool } from './db.ts';

export const healthRouter = Router();

const REQUIRED_TABLES = [
  'tenants', 'products', 'warehouses', 'inventory_batches', 'inventory_balances',
  'sales', 'sale_items', 'sale_payments', 'refunds', 'restaurant_tables',
  'kitchen_orders', 'kitchen_order_items', 'recipes', 'recipe_ingredients',
];

healthRouter.get('/db', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT current_database() AS database,
              current_setting('server_version') AS version,
              ARRAY(
                SELECT required.table_name
                  FROM unnest($1::text[]) AS required(table_name)
                 WHERE to_regclass('public.' || required.table_name) IS NULL
                 ORDER BY required.table_name
              ) AS missing_tables`,
      [REQUIRED_TABLES],
    );
    const missingTables = result.rows[0]?.missing_tables ?? [];
    res.status(missingTables.length ? 503 : 200).json({
      ok: missingTables.length === 0,
      connected: true,
      provider: 'neon-postgresql',
      database: result.rows[0]?.database,
      postgresVersion: result.rows[0]?.version,
      schemaReady: missingTables.length === 0,
      missingTables,
    });
  } catch {
    res.status(503).json({
      ok: false,
      connected: false,
      provider: 'neon-postgresql',
      schemaReady: false,
      error: 'Database connection unavailable.',
    });
  }
});

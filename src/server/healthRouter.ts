import { Router } from 'express';
import { pool } from './db.ts';

export const healthRouter = Router();

healthRouter.get('/db', async (_req, res) => {
  try {
    const result = await pool.query('SELECT current_database() AS database, current_setting(\'server_version\') AS version');
    res.json({
      ok: true,
      provider: 'neon-postgresql',
      database: result.rows[0]?.database,
      postgresVersion: result.rows[0]?.version,
    });
  } catch {
    res.status(503).json({
      ok: false,
      provider: 'neon-postgresql',
      error: 'Database connection unavailable.',
    });
  }
});

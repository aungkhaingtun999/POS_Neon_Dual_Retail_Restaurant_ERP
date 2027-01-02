import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { healthRouter } from './src/server/healthRouter.ts';
import { authRouter } from './src/server/auth/router.ts';
import { retailRouter } from './src/server/retailRouter.ts';
import { restaurantRouter } from './src/server/restaurantRouter.ts';
import { purchaseOrderRouter } from './src/server/purchaseOrderRouter.ts';
import { platformOwnerRouter } from './src/server/platformOwnerRouter.ts';
import { originMatches, requireSameOriginForUnsafeRequests } from './src/server/auth/csrf.ts';
import { parseTrustProxyHops } from './src/server/auth/proxyTrust.ts';
import { verifyRuntimeDatabaseRoles } from './src/server/db.ts';

const app = express();
const port = Number(process.env.PORT ?? 3000);
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const trustProxyHops = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS);

app.disable('x-powered-by');
app.set('trust proxy', trustProxyHops);
app.use(express.json({ limit: '1mb' }));
app.use('/api', requireSameOriginForUnsafeRequests);
app.use('/api/health', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/retail', retailRouter);
app.use('/api/restaurant', restaurantRouter);
app.use('/api/purchasing', purchaseOrderRouter);
app.use('/api/platform-owner', platformOwnerRouter);
app.use('/api/*', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

async function start() {
  if (process.env.NODE_ENV === 'production'
    && (!process.env.APP_ORIGIN || !originMatches(process.env.APP_ORIGIN, process.env.APP_ORIGIN))) {
    throw new Error('APP_ORIGIN must be configured as a valid exact HTTP(S) origin in production.');
  }
  if (process.env.NODE_ENV === 'production' || process.env.VERIFY_DATABASE_ROLES === '1') {
    await verifyRuntimeDatabaseRoles();
  }
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.join(rootDir, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
  } else {
    const vite = await createViteServer({
      configFile: path.join(rootDir, 'vite.config.ts'),
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`POS Neon ERP is running on port ${port}`);
  });
}

start().catch((error) => {
  console.error('Application startup failed:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
});

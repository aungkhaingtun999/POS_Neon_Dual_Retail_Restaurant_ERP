import 'dotenv/config';
import express from 'express';
import { healthRouter } from './src/server/healthRouter.ts';

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use('/api/health', healthRouter);
app.get('/api/*', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

app.listen(port, '0.0.0.0', () => {
  console.log(`POS Neon ERP API listening on port ${port}`);
});

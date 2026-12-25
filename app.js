import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { router } from './routes.js';
import { errorHandler, notFound } from './lib/errors.js';
import { openapi } from './openapi.js';
import { query } from './db.js';
import { redis } from './redis.js';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// Keep the raw bytes: webhook signatures are computed over them.
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get('/', (_req, res) => res.redirect('/docs'));
app.get('/health', async (_req, res) => {
  await Promise.all([query('SELECT 1'), redis.ping()]);
  res.json({ ok: true });
});
app.get('/openapi.json', (_req, res) => res.json(openapi));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.use('/api', router);
app.use(() => { throw notFound('Route'); });
app.use(errorHandler);

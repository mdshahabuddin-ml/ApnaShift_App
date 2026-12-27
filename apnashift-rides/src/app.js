// Express app factory for the rides service (separate process, port 3001).
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import { query } from './db.js';
import { ridesRoutes } from './routes/rides.js';
import { driverRideRoutes } from './routes/driver.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  if (config.trustProxy !== '') {
    app.set('trust proxy', Number(config.trustProxy) || config.trustProxy);
  }

  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigin === '*' ? '*' : config.corsOrigin.split(',').map((s) => s.trim()),
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  app.use(
    '/api',
    rateLimit({
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { ok: false, error: 'too_many_attempts' },
    }),
  );

  // Health (no auth) — DB ping for orchestrators.
  app.get('/api/health', async (_req, res) => {
    try {
      await query('SELECT 1 AS ok');
      res.json({ ok: true, service: 'rides', env: config.env });
    } catch {
      res.status(503).json({ ok: false, error: 'db_unavailable' });
    }
  });
  app.get('/api/ready', async (_req, res) => {
    try {
      await query('SELECT 1 AS ok');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false, error: 'db_unavailable' });
    }
  });

  app.use('/api/rides', ridesRoutes);
  // Driver sub-routes: /api/driver/rides/...
  app.use('/api/driver/rides', driverRideRoutes);

  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: 'not_found' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'invalid_json' });
    }
    const status = err.status ?? err.statusCode ?? 500;
    console.error('[rides] error:', err.message);
    res.status(status).json({
      ok: false,
      error: status === 500 ? 'server_error' : err.message,
      ...(err.details ? { details: err.details } : {}),
      ...(config.env === 'development' && status === 500 ? { stack: err.stack } : {}),
    });
  });

  return app;
}

export const app = createApp();

// Entry point: rides service listens on its own port (default 3001).
// Shares JWT_SECRET + MSSQL with apnashift-backend (separate process).
import { app } from './app.js';
import { pool } from './db.js';
import { config } from './config.js';

if (!config.jwtSecret || config.jwtSecret.length < 32) {
  console.error('[rides] JWT_SECRET missing/chhota (min 32) — backend .env check karo.');
  process.exit(1);
}

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[rides] ApnaShift Rides API listening on 0.0.0.0:${config.port} (${config.env})`);
});

function shutdown(signal) {
  console.log(`[rides] ${signal} mila — band kar rahe hain...`);
  server.close(() => {
    pool
      .end()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('[rides] unhandled rejection:', err?.message ?? err);
  process.exit(1);
});

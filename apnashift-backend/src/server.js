// Entry point: listen + graceful shutdown only. No business logic here.
import { app } from './app.js';
import { config } from './config.js';
import { pool, query } from './db.js';
import { startAnnouncementTicker } from './services/announcements.js';
import { startReleaseTicker } from './services/appUpdates.js';
import { startMonitoringTicker } from './services/monitoringTicker.js';

// Auth is meaningless without JWT — do not start silently.
if (!config.jwtSecret) {
  console.error('[server] JWT_SECRET missing hai — .env me set karke dobara start karo.');
  process.exit(1);
}
// Short secrets are brute-forceable — minimum 32 chars.
if (config.jwtSecret.length < 32) {
  console.error('[server] JWT_SECRET bahut chhota hai (min 32 chars) — lamba random secret rakho.');
  process.exit(1);
}
// Production hard-fails (review Wave 1):
// - OTP_PEPPER required — pepper must never fall back to JWT_SECRET (M5).
// - RBAC tables must exist — requirePermission() fails closed without them
//   (permissions.js), but refusing to boot is louder than a later 403 (H1).
if (config.env === 'production') {
  if (!process.env.OTP_PEPPER) {
    console.error('[server] OTP_PEPPER missing (production) — .env me random secret daal kar dobara start karo.');
    process.exit(1);
  }
  try {
    await query('SELECT 1 FROM admin_role_members WHERE 1 = 0');
  } catch (err) {
    console.error(
      `[server] RBAC table check fail (code ${err?.code ?? '?'}) — db/mssql/013 ya DB connectivity check karo. Production start nahi hogi.`,
    );
    process.exit(1);
  }
}

// Host explicitly 0.0.0.0 — LAN/physical-device testing ke liye zaroori
// (sirf localhost par bind karne se phone `http://<laptop-IP>:3000` par
// connect nahi kar pata). Production me bhi sahi hai (container platforms
// all-interfaces expect karte hain).
const server = app.listen(config.port, '0.0.0.0', () => {
  // Log only port + env — never DATABASE_URL/JWT.
  console.log(`[server] ApnaShift API listening on 0.0.0.0:${config.port} (${config.env})`);
  // Scheduled announcement + app-release pushes (30s tickers, in-process).
  startAnnouncementTicker();
  startReleaseTicker();
  // Monitoring health checks -> typed alerts (DB/booking/payment/server).
  startMonitoringTicker();
});

function shutdown(signal) {
  console.log(`[server] ${signal} mila — band kar rahe hain...`);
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
  console.error('[server] unhandled rejection:', err?.message ?? err);
  process.exit(1);
});

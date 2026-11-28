// Background health checks that raise typed alerts (in-process ticker, same
// pattern as the announcement/release tickers). Each check is independent
// and best-effort; a failing check never stops the others.
//   database : SELECT 1 probe. While the DB is down nothing can be written,
//              so the outage is remembered in memory and recorded as ONE
//              critical alert (with its duration) the moment the DB is back.
//   booking  : bookings still 'pending' (no driver) after N minutes.
//   payment  : cash payments still 'pending' (driver never confirmed) after N hours.
//   server   : process RSS above MONITOR_RSS_ALERT_MB.
import { query } from '../db.js';
import { raiseAlert } from './monitoring.js';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined ? Number(v) : d);

export function tickerConfig(env = process.env) {
  return {
    intervalMs: num(env.MONITOR_INTERVAL_MS, 60000),
    stalePendingMinutes: num(env.MONITOR_STALE_BOOKING_MIN, 30),
    stalePaymentHours: num(env.MONITOR_STALE_PAYMENT_HOURS, 48),
    rssAlertMb: num(env.MONITOR_RSS_ALERT_MB, 1024),
  };
}

let dbDownSince = null;
let lastDbError = null;

export async function checkDatabase(now = Date.now()) {
  try {
    await query('SELECT 1 AS ok', []);
  } catch (err) {
    if (!dbDownSince) dbDownSince = now;
    lastDbError = err?.message ?? 'unknown';
    console.error('[monitor] database probe failed:', lastDbError);
    return { up: false };
  }
  if (dbDownSince) {
    const secs = Math.round((now - dbDownSince) / 1000);
    dbDownSince = null;
    await raiseAlert({
      type: 'database',
      severity: 'critical',
      title: 'Database was unreachable',
      message: `Database probe failed for ~${secs}s (last error: ${lastDbError}). Connection restored.`,
      source: 'health_ticker',
      dedupeKey: 'database:outage',
    });
  }
  return { up: true };
}

export async function checkStaleBookings(cfg, now = Date.now()) {
  const cutoff = new Date(now - cfg.stalePendingMinutes * 60000);
  const r = await query(
    `SELECT COUNT(*) AS n FROM bookings WHERE status = 'pending' AND created_at < $1`,
    [cutoff],
  );
  const n = Number(r.rows[0]?.n ?? 0);
  if (n > 0) {
    await raiseAlert({
      type: 'booking',
      severity: n >= 5 ? 'critical' : 'warning',
      title: 'Bookings waiting for a driver',
      message: `${n} booking(s) still pending with no driver after ${cfg.stalePendingMinutes} minutes.`,
      source: 'health_ticker',
      dedupeKey: 'booking:stale_pending',
    });
  }
  return n;
}

export async function checkStalePayments(cfg, now = Date.now()) {
  const cutoff = new Date(now - cfg.stalePaymentHours * 3600000);
  const r = await query(
    `SELECT COUNT(*) AS n FROM payments WHERE payment_status = 'pending' AND created_at < $1`,
    [cutoff],
  );
  const n = Number(r.rows[0]?.n ?? 0);
  if (n > 0) {
    await raiseAlert({
      type: 'payment',
      severity: 'warning',
      title: 'Cash payments not confirmed',
      message: `${n} payment(s) still pending (cash not confirmed by driver) after ${cfg.stalePaymentHours} hours.`,
      source: 'health_ticker',
      dedupeKey: 'payment:stale_pending',
    });
  }
  return n;
}

export async function checkServer(cfg, rssBytes = process.memoryUsage().rss) {
  const mb = Math.round(rssBytes / 1048576);
  if (mb > cfg.rssAlertMb) {
    await raiseAlert({
      type: 'server',
      severity: 'warning',
      title: 'High server memory usage',
      message: `API process memory is ${mb} MB (alert threshold ${cfg.rssAlertMb} MB).`,
      source: 'health_ticker',
      dedupeKey: 'server:memory',
    });
  }
  return mb;
}

export async function runHealthChecks(cfg = tickerConfig()) {
  const db = await checkDatabase();
  if (!db.up) return; // other checks need the DB
  for (const check of [checkStaleBookings, checkStalePayments, checkServer]) {
    try {
      await check(cfg);
    } catch (err) {
      console.error(`[monitor] ${check.name} failed:`, err?.message ?? err);
    }
  }
}

let timer = null;
export function startMonitoringTicker(cfg = tickerConfig()) {
  if (timer || cfg.intervalMs <= 0) return;
  const tick = () => runHealthChecks(cfg).catch(() => {});
  setTimeout(tick, 10000).unref(); // let DB/creds settle after boot
  timer = setInterval(tick, cfg.intervalMs);
  timer.unref();
}

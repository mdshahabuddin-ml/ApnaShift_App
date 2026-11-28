// System monitoring: error catalog, activity log, alerts.
//
// Contract: every recorder here is BEST-EFFORT and never throws into a
// request — monitoring must not break the feature it observes (same rule as
// logAuditSafe / queueNotification). Writes run after the response is sent.
//
// Privacy: request bodies, query strings, tokens and passwords are NEVER
// stored. Error messages are scrubbed of phone-like digit runs and emails.
import { query } from '../db.js';
import { publishAdminBooking } from './tracking.js';

export const ALERT_TYPES = ['server', 'database', 'booking', 'payment', 'security'];
export const ALERT_SEVERITIES = ['info', 'warning', 'critical'];
export const ALERT_STATUSES = ['open', 'acknowledged', 'resolved'];
export const ERROR_SEVERITIES = ['info', 'warning', 'error', 'critical'];
export const ERROR_STATUSES = ['open', 'acknowledged', 'resolved', 'ignored'];
export const ERROR_CATEGORIES = ['server', 'database', 'booking', 'payment', 'security', 'validation', 'client'];

// ------------------------------------------------------------ pure helpers

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// /api/bookings/2f1c...-.../cancel?x=1 -> /api/bookings/:id/cancel
export function normalizePath(url) {
  const p = String(url ?? '').split('?')[0];
  return p
    .replace(UUID_RE, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .slice(0, 300);
}

// First UUID in the path = the entity the request acted on.
export function entityIdFromPath(url) {
  const m = String(url ?? '').split('?')[0].match(UUID_RE);
  return m ? m[0].toLowerCase() : null;
}

// /api/admin/drivers/:id/verify -> 'drivers'; /api/bookings -> 'bookings'
export function entityFromPath(url) {
  const parts = normalizePath(url).split('/').filter(Boolean);
  const rest = parts[0] === 'api' ? parts.slice(1) : parts;
  const skip = new Set(['admin', 'driver', 'control-center', 'superadmin']);
  const seg = rest.find((s) => !skip.has(s) && !s.startsWith(':')) ?? rest[0] ?? 'unknown';
  return seg.slice(0, 60);
}

// Remove phone numbers (6+ digit runs) and emails from free text.
export function scrub(text, max = 500) {
  return String(text ?? '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\d{6,}/g, '[num]')
    .slice(0, max);
}

const DB_ERROR_NAMES = new Set(['ConnectionError', 'RequestError', 'TransactionError', 'PreparedStatementError']);
const DB_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ETIMEOUT', 'ETIMEDOUT', 'ESOCKET', 'ELOGIN', 'ECONNCLOSED',
  'ENOTOPEN', 'EREQUEST', 'EINSTLOOKUP', '57P01', '08006', '08001', '42P01', '23503', '23514',
]);

export function isDatabaseError(err) {
  if (!err) return false;
  if (DB_ERROR_NAMES.has(err.name)) return true;
  if (typeof err.code === 'string' && DB_ERROR_CODES.has(err.code)) return true;
  return typeof err.number === 'number'; // tedious/mssql server error number
}

const BOOKING_PATH = /^\/api\/(bookings|driver\/bookings|admin\/bookings|whatsapp)/;
const PAYMENT_PATH = /(payment|settlement|ledger|adjust|commission|payout|reconcil)/;

// Response/exception -> catalog classification.
// detail: { err?, status, method, path, bodyError? }
export function classifyError({ err = null, status, path = '', bodyError = null }) {
  const p = String(path);
  const httpStatus = Number(status) || 500;
  const db = httpStatus >= 500 && isDatabaseError(err);
  let category;
  if (db) category = 'database';
  else if (httpStatus >= 500 && PAYMENT_PATH.test(p)) category = 'payment';
  else if (httpStatus >= 500 && BOOKING_PATH.test(p)) category = 'booking';
  else if (httpStatus >= 500) category = 'server';
  else if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429) category = 'security';
  else if (httpStatus === 400 || httpStatus === 422) category = 'validation';
  else category = 'client';

  let severity;
  if (httpStatus >= 500) severity = db || category === 'payment' ? 'critical' : 'error';
  else if (category === 'security') severity = 'warning';
  else severity = 'info';

  // Stable machine code: response error code (4xx) or exception identity (5xx).
  let code;
  if (httpStatus >= 500) {
    code = (typeof err?.code === 'string' && err.code) || err?.name || bodyError || 'server_error';
  } else {
    code = bodyError || `http_${httpStatus}`;
  }
  code = String(code).slice(0, 100);
  const message = scrub(err?.message || bodyError || `HTTP ${httpStatus}`);
  return { code, message, severity, category, httpStatus };
}

export function fingerprintOf({ code, method, path }) {
  return `${code}|${String(method ?? '').toUpperCase()} ${normalizePath(path)}`.slice(0, 200);
}

// Which alert (if any) a catalogued 5xx raises. 4xx never alerts directly
// (security alerts come from thresholds in observeSecurity).
export function alertForError(c) {
  if (c.httpStatus < 500) return null;
  const type = { database: 'database', payment: 'payment', booking: 'booking' }[c.category] ?? 'server';
  return {
    type,
    severity: type === 'database' || type === 'payment' ? 'critical' : 'warning',
    title: `${type[0].toUpperCase()}${type.slice(1)} error: ${c.code}`,
    message: c.message,
    source: 'error_handler',
    dedupeKey: `${type}:${c.code}`,
  };
}

// ------------------------------------------------------- in-flight tracking
// Tests (and graceful shutdown) can await all pending background writes.
const inflight = new Set();
function track(promise) {
  const p = promise.catch(() => {}).finally(() => inflight.delete(p));
  inflight.add(p);
  return p;
}
export async function monitoringIdle() {
  while (inflight.size) await Promise.all([...inflight]);
}

function warn(what, err) {
  // One line, message only (never stack/SQL params).
  console.error(`[monitor] ${what} failed:`, err?.message ?? err);
}

// ------------------------------------------------------------- error catalog

async function upsertError(c, { method, path }) {
  const fingerprint = fingerprintOf({ code: c.code, method, path });
  const npath = normalizePath(path);
  const update = () =>
    query(
      `UPDATE error_catalog
          SET occurrences = occurrences + 1, last_seen = now(), message = $2,
              http_status = $3, last_method = $4, last_path = $5, severity = $6,
              status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END
        WHERE fingerprint = $1`,
      [fingerprint, c.message, c.httpStatus, method, npath, c.severity],
    );
  const u = await update();
  if (u.rowCount > 0) return { fingerprint, isNew: false };
  try {
    await query(
      `INSERT INTO error_catalog
         (fingerprint, code, message, severity, category, http_status, last_method, last_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [fingerprint, c.code, c.message, c.severity, c.category, c.httpStatus, method, npath],
    );
    return { fingerprint, isNew: true };
  } catch (err) {
    if (err.code !== '23505') throw err;
    await update(); // lost the insert race — count it on the winner's row
    return { fingerprint, isNew: false };
  }
}

// Called once per errored response (status >= 400). Never throws.
export function recordError({ err = null, status, method, path, bodyError = null }) {
  const c = classifyError({ err, status, path, bodyError });
  return track(
    (async () => {
      try {
        await upsertError(c, { method, path });
      } catch (e) {
        warn('error catalog write', e);
      }
      const a = alertForError(c);
      if (a) await raiseAlert(a);
    })(),
  );
}

// -------------------------------------------------------------- activity log

// Never throws. entry: { actorType, actorId, actorRole, action, entity,
// entityId, method, path, statusCode, ip, userAgent }
export function recordActivity(e) {
  return track(
    query(
      `INSERT INTO activity_logs
         (actor_type, actor_id, actor_role, action, entity, entity_id,
          method, path, status_code, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        e.actorType,
        e.actorId ?? null,
        e.actorRole ?? null,
        String(e.action).slice(0, 150),
        String(e.entity).slice(0, 60),
        e.entityId ?? null,
        e.method ?? null,
        e.path ? normalizePath(e.path) : null,
        e.statusCode ?? null,
        e.ip ? String(e.ip).slice(0, 60) : null,
        e.userAgent ? String(e.userAgent).slice(0, 300) : null,
      ],
    ).catch((err) => warn('activity log write', err)),
  );
}

// ------------------------------------------------------------------- alerts

const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 };

export function toPublicAlert(r) {
  return {
    id: r.id,
    type: r.type,
    severity: r.severity,
    status: r.status,
    title: r.title,
    message: r.message ?? null,
    source: r.source ?? null,
    occurrences: Number(r.occurrences ?? 1),
    created_at: r.created_at,
    last_seen: r.last_seen,
    acknowledged_by: r.acknowledged_by ?? null,
    acknowledged_at: r.acknowledged_at ?? null,
    resolved_by: r.resolved_by ?? null,
    resolved_at: r.resolved_at ?? null,
  };
}

const ALERT_COLS = `id, type, severity, status, title, message, source, occurrences,
  created_at, last_seen, acknowledged_by, acknowledged_at, resolved_by, resolved_at`;

// Notify every connected admin dashboard (SSE). Returns delivered count.
export function notifyAdmins(alert, isNew) {
  return publishAdminBooking('system_alert', { ...toPublicAlert(alert), is_new: isNew });
}

// Open-or-bump. A repeat of an unresolved alert (same dedupeKey) increments
// occurrences (and escalates severity) instead of creating a new row, so
// admins are notified once per incident. Never throws; returns
// { alert, isNew } or null when the DB is unreachable.
export async function raiseAlert({ type, severity = 'warning', title, message = null, source = null, dedupeKey }) {
  if (!ALERT_TYPES.includes(type)) throw new Error(`raiseAlert: bad type ${type}`);
  const sev = ALERT_SEVERITIES.includes(severity) ? severity : 'warning';
  const key = String(dedupeKey ?? `${type}:${title}`).slice(0, 200);
  const msg = message === null ? null : scrub(message, 1000);
  const bump = async () => {
    const cur = await query(
      `SELECT ${ALERT_COLS} FROM system_alerts WHERE dedupe_key = $1 AND status <> 'resolved'`,
      [key],
    );
    if (cur.rowCount === 0) return null;
    const row = cur.rows[0];
    const nextSev = SEVERITY_RANK[sev] > SEVERITY_RANK[row.severity] ? sev : row.severity;
    const up = await query(
      `UPDATE system_alerts
          SET occurrences = occurrences + 1, last_seen = now(), severity = $2, message = $3
        WHERE id = $1
        RETURNING ${ALERT_COLS}`,
      [row.id, nextSev, msg ?? row.message],
    );
    return up.rows[0] ?? null;
  };
  try {
    const bumped = await bump();
    if (bumped) return { alert: toPublicAlert(bumped), isNew: false };
    try {
      const ins = await query(
        `INSERT INTO system_alerts (type, severity, title, message, source, dedupe_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${ALERT_COLS}`,
        [type, sev, String(title).slice(0, 200), msg, source, key],
      );
      const alert = toPublicAlert(ins.rows[0]);
      notifyAdmins(alert, true);
      console.warn(`[monitor] ALERT ${sev.toUpperCase()} ${type}: ${alert.title}`);
      return { alert, isNew: true };
    } catch (err) {
      if (err.code !== '23505') throw err;
      const again = await bump(); // concurrent raiser opened it first
      return again ? { alert: toPublicAlert(again), isNew: false } : null;
    }
  } catch (err) {
    warn('raise alert', err);
    return null;
  }
}

// ----------------------------------------------- security thresholds (memory)
// Sliding window per (kind, ip). 10 failed logins / 20 admin-area denials
// from one IP inside 5 minutes -> one security alert (deduped per IP).
const WINDOW_MS = 5 * 60 * 1000;
export const SECURITY_THRESHOLDS = { login_failed: 10, admin_forbidden: 20 };
const hits = new Map(); // `${kind}|${ip}` -> number[] (timestamps)

export function resetSecurityCounters() {
  hits.clear();
}

export function countSecurityHit(kind, ip, now = Date.now()) {
  const k = `${kind}|${ip}`;
  const list = (hits.get(k) ?? []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(k, list);
  if (hits.size > 5000) hits.delete(hits.keys().next().value); // bound memory
  return list.length;
}

// Called for every response; decides whether a security alert is due.
export function observeSecurity({ method, path, status, ip }) {
  const p = String(path ?? '');
  const s = Number(status);
  if (s === 429) {
    return track(
      raiseAlert({
        type: 'security',
        severity: 'warning',
        title: 'Rate limit triggered',
        message: `Rate limit hit on ${method} ${normalizePath(p)} from ${ip ?? 'unknown IP'}`,
        source: 'rate_limiter',
        dedupeKey: `security:rate_limit:${ip}`,
      }),
    );
  }
  let kind = null;
  if (s === 401 && /\/login$/.test(p.split('?')[0])) kind = 'login_failed';
  else if ((s === 401 || s === 403) && p.startsWith('/api/admin')) kind = 'admin_forbidden';
  if (!kind) return null;
  const n = countSecurityHit(kind, ip ?? 'unknown');
  if (n !== SECURITY_THRESHOLDS[kind]) return null; // alert exactly once per window crossing
  return track(
    raiseAlert({
      type: 'security',
      severity: kind === 'login_failed' ? 'critical' : 'warning',
      title: kind === 'login_failed' ? 'Repeated failed logins' : 'Repeated admin access denials',
      message: `${n} ${kind === 'login_failed' ? 'failed login attempts' : 'denied admin requests'} from ${ip ?? 'unknown IP'} within 5 minutes`,
      source: 'security_monitor',
      dedupeKey: `security:${kind}:${ip}`,
    }),
  );
}

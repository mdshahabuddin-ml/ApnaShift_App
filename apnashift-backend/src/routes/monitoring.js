// System monitoring dashboard API — admin only (super_admin passes too).
//   GET   /api/admin/monitoring/summary
//   GET   /api/admin/monitoring/errors            ?status&severity&category&q&page&limit
//   PATCH /api/admin/monitoring/errors/:id        { status, notes? }
//   GET   /api/admin/monitoring/activity          ?q&actor_type&actor_id&entity&method&ip&from&to&page&limit
//   GET   /api/admin/monitoring/alerts            ?type&status&severity&page&limit
//   POST  /api/admin/monitoring/alerts            { type, severity, title, message? } (manual)
//   PATCH /api/admin/monitoring/alerts/:id        { status: acknowledged|resolved }
// Live alerts: 'system_alert' events on GET /api/admin/bookings/stream.
import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { parseBody, parseQuery } from '../validation/booking.js';
import { validateIdParam } from '../utils/validate.js';
import {
  errorListQuery,
  errorStatusBody,
  activityQuery,
  alertListQuery,
  alertStatusBody,
  alertCreateBody,
} from '../validation/monitoring.js';
import { raiseAlert, toPublicAlert, notifyAdmins } from '../services/monitoring.js';

export const monitoringRoutes = Router();
monitoringRoutes.use('/monitoring', requireAuth, requireRole('admin'));

// User text -> safe LIKE pattern (wildcards stripped; both engines).
function likeParam(q) {
  return `%${q.toLowerCase().replace(/[%_[\]\\]/g, '')}%`;
}

// Tiny WHERE builder: keeps every value parameterized.
function whereBuilder() {
  const clauses = [];
  const params = [];
  return {
    eq(col, v) {
      if (v === undefined || v === null || v === '') return;
      params.push(v);
      clauses.push(`${col} = $${params.length}`);
    },
    op(col, opr, v) {
      if (v === undefined || v === null || v === '') return;
      params.push(v);
      clauses.push(`${col} ${opr} $${params.length}`);
    },
    anyLike(cols, q) {
      if (!q) return;
      params.push(likeParam(q));
      const n = params.length;
      clauses.push(`(${cols.map((c) => `LOWER(${c}) LIKE $${n}`).join(' OR ')})`);
    },
    sql() {
      return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    },
    params,
  };
}

async function paged(table, cols, w, order, page, limit) {
  const where = w.sql();
  const total = await query(`SELECT COUNT(*) AS n FROM ${table} ${where}`, w.params);
  const rows = await query(
    `SELECT ${cols} FROM ${table} ${where} ORDER BY ${order} LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, limit, (page - 1) * limit],
  );
  return { rows: rows.rows, total: Number(total.rows[0]?.n ?? 0), page, limit };
}

function toPublicError(r) {
  return {
    id: r.id,
    code: r.code,
    message: r.message,
    severity: r.severity,
    category: r.category,
    http_status: r.http_status === null || r.http_status === undefined ? null : Number(r.http_status),
    last_method: r.last_method ?? null,
    last_path: r.last_path ?? null,
    count: Number(r.occurrences),
    first_seen: r.first_seen,
    last_seen: r.last_seen,
    status: r.status,
    status_changed_by: r.status_changed_by ?? null,
    status_changed_at: r.status_changed_at ?? null,
    notes: r.notes ?? null,
  };
}

const ERROR_COLS = `id, code, message, severity, category, http_status, last_method, last_path,
  occurrences, first_seen, last_seen, status, status_changed_by, status_changed_at, notes`;
const ALERT_COLS = `id, type, severity, status, title, message, source, occurrences,
  created_at, last_seen, acknowledged_by, acknowledged_at, resolved_by, resolved_at`;
const ACTIVITY_COLS = `id, actor_type, actor_id, actor_role, action, entity, entity_id,
  method, path, status_code, ip, user_agent, created_at`;

// ------------------------------------------------------------------ summary
monitoringRoutes.get('/monitoring/summary', async (req, res, next) => {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const errors = await query(
      `SELECT status, severity, COUNT(*) AS n FROM error_catalog GROUP BY status, severity`,
      [],
    );
    const errors24h = await query(
      `SELECT COUNT(*) AS n FROM error_catalog WHERE last_seen >= $1`,
      [since],
    );
    const alerts = await query(
      `SELECT type, severity, COUNT(*) AS n FROM system_alerts WHERE status <> 'resolved' GROUP BY type, severity`,
      [],
    );
    const activity24h = await query(
      `SELECT COUNT(*) AS n FROM activity_logs WHERE created_at >= $1`,
      [since],
    );
    const byType = Object.fromEntries(['server', 'database', 'booking', 'payment', 'security'].map((t) => [t, 0]));
    let critical = 0;
    for (const r of alerts.rows) {
      byType[r.type] = (byType[r.type] ?? 0) + Number(r.n);
      if (r.severity === 'critical') critical += Number(r.n);
    }
    const openErrors = errors.rows
      .filter((r) => r.status === 'open')
      .reduce((s, r) => s + Number(r.n), 0);
    res.json({
      ok: true,
      errors: { open: openErrors, seen_last_24h: Number(errors24h.rows[0]?.n ?? 0) },
      alerts: { open_by_type: byType, open_critical: critical },
      activity: { last_24h: Number(activity24h.rows[0]?.n ?? 0) },
    });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------ error catalog
monitoringRoutes.get('/monitoring/errors', async (req, res, next) => {
  try {
    const f = parseQuery(errorListQuery, req.query);
    const w = whereBuilder();
    w.eq('status', f.status);
    w.eq('severity', f.severity);
    w.eq('category', f.category);
    w.anyLike(['code', 'message', 'last_path'], f.q);
    const out = await paged('error_catalog', ERROR_COLS, w, 'last_seen DESC', f.page, f.limit);
    res.json({ ok: true, errors: out.rows.map(toPublicError), total: out.total, page: out.page, limit: out.limit });
  } catch (err) {
    next(err);
  }
});

monitoringRoutes.patch('/monitoring/errors/:id', validateIdParam, async (req, res, next) => {
  try {
    const { status, notes } = parseBody(errorStatusBody, req.body);
    const r = await query(
      `UPDATE error_catalog
          SET status = $2, notes = COALESCE($3, notes),
              status_changed_by = $4, status_changed_at = now()
        WHERE id = $1
        RETURNING ${ERROR_COLS}`,
      [req.params.id, status, notes ?? null, req.user.id],
    );
    if (r.rowCount === 0) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json({ ok: true, error_entry: toPublicError(r.rows[0]) });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------- activity log
monitoringRoutes.get('/monitoring/activity', async (req, res, next) => {
  try {
    const f = parseQuery(activityQuery, req.query);
    const w = whereBuilder();
    w.eq('actor_type', f.actor_type);
    w.eq('actor_id', f.actor_id);
    w.eq('entity', f.entity);
    w.eq('method', f.method);
    w.eq('ip', f.ip);
    w.op('created_at', '>=', f.from ? new Date(f.from) : undefined);
    w.op('created_at', '<=', f.to ? new Date(f.to) : undefined);
    w.anyLike(['action', 'entity', 'path', 'actor_id', 'ip'], f.q);
    const out = await paged('activity_logs', ACTIVITY_COLS, w, 'created_at DESC', f.page, f.limit);
    res.json({
      ok: true,
      activity: out.rows.map((r) => ({ ...r, status_code: r.status_code === null ? null : Number(r.status_code) })),
      total: out.total,
      page: out.page,
      limit: out.limit,
    });
  } catch (err) {
    next(err);
  }
});

// ------------------------------------------------------------------- alerts
monitoringRoutes.get('/monitoring/alerts', async (req, res, next) => {
  try {
    const f = parseQuery(alertListQuery, req.query);
    const w = whereBuilder();
    w.eq('type', f.type);
    w.eq('status', f.status);
    w.eq('severity', f.severity);
    const out = await paged('system_alerts', ALERT_COLS, w, 'last_seen DESC', f.page, f.limit);
    res.json({ ok: true, alerts: out.rows.map(toPublicAlert), total: out.total, page: out.page, limit: out.limit });
  } catch (err) {
    next(err);
  }
});

monitoringRoutes.post('/monitoring/alerts', async (req, res, next) => {
  try {
    const b = parseBody(alertCreateBody, req.body);
    const r = await raiseAlert({
      type: b.type,
      severity: b.severity,
      title: b.title,
      message: b.message ?? null,
      source: `admin:${req.user.id}`,
      dedupeKey: `manual:${b.type}:${b.title.toLowerCase()}`,
    });
    if (!r) return res.status(503).json({ ok: false, error: 'alert_store_unavailable' });
    res.status(r.isNew ? 201 : 200).json({ ok: true, alert: r.alert, is_new: r.isNew });
  } catch (err) {
    next(err);
  }
});

// Lifecycle: open -> acknowledged -> resolved (open -> resolved allowed).
// A resolved alert is final; a recurrence opens a NEW row (filtered unique).
monitoringRoutes.patch('/monitoring/alerts/:id', validateIdParam, async (req, res, next) => {
  try {
    const { status } = parseBody(alertStatusBody, req.body);
    const sql =
      status === 'acknowledged'
        ? `UPDATE system_alerts SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = now()
            WHERE id = $1 AND status = 'open' RETURNING ${ALERT_COLS}`
        : `UPDATE system_alerts SET status = 'resolved', resolved_by = $2, resolved_at = now()
            WHERE id = $1 AND status <> 'resolved' RETURNING ${ALERT_COLS}`;
    const r = await query(sql, [req.params.id, req.user.id]);
    if (r.rowCount === 0) {
      const found = await query('SELECT status FROM system_alerts WHERE id = $1', [req.params.id]);
      if (found.rowCount === 0) return res.status(404).json({ ok: false, error: 'not_found' });
      return res.status(409).json({ ok: false, error: 'invalid_transition', current: found.rows[0].status });
    }
    const alert = toPublicAlert(r.rows[0]);
    notifyAdmins(alert, false); // other open dashboards update live
    res.json({ ok: true, alert });
  } catch (err) {
    next(err);
  }
});

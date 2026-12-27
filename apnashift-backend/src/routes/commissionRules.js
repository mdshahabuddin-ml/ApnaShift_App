// Commission rules engine + per-driver overrides (Super Admin Control Center).
// Mounted at /api/admin AFTER adminRoutes / adminSettlementRoutes (their
// blanket auth gates run first — /api/admin/login must never enter this
// router, which is exactly why it is not mounted before them). Own gates are
// kept so the router stays self-contained:
//   GET    /commission-rules               — list + filters   (admin+)
//   POST   /commission-rules               — create           (super_admin)
//   GET    /commission-rules/resolve       — chain resolver   (admin+)
//   POST   /commission-rules/preview       — dry-run candidate(admin+)
//   GET    /commission-rules/:id           — single           (admin+)
//   PATCH  /commission-rules/:id           — merge-update     (super_admin)
//   DELETE /commission-rules/:id           — delete + audit   (super_admin)
//   GET    /driver-commission-profiles     — list overrides   (admin+)
//   GET    /driver-commission-profiles/:driverId — one        (admin+)
//   PUT    /driver-commission-profiles/:driverId — upsert/clear(super_admin)
// super_admin passes every gate; plain admin reads but never writes.
// All writes are audited (audit_logs, best-effort like announcements).
import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validateIdParam } from '../utils/validate.js';
import { logAuditSafe } from '../services/audit.js';
import { VEHICLE_TO_DB, VEHICLE_TO_API } from '../validation/auth.js';
import {
  parseBody,
  parseQuery,
  ruleCreateSchema,
  ruleUpdateSchema,
  ruleListQuerySchema,
  resolveQuerySchema,
  previewSchema,
  profileListQuerySchema,
  profileUpdateSchema,
} from '../validation/commissionRules.js';
import {
  RULE_COLS,
  toPublicRule,
  toPublicProfile,
  pickRule,
  resolveCommission,
  activeRulesAt,
  listRules,
  getRule,
  getProfile,
  listProfiles,
} from '../services/commissionRules.js';

export const commissionRulesRoutes = Router();

const superOnly = requireRole('super_admin');
commissionRulesRoutes.use(requireAuth, requireRole('admin'));

// commission_rules.id is INT — utils/validate.js validateIdParam is UUID-only.
function validateIntId(req, res, next) {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  next();
}

function iso(v) {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function assertDriverExists(driverId) {
  const d = await query('SELECT id FROM drivers WHERE id = $1', [driverId]);
  if (d.rowCount === 0) {
    const err = new Error('driver_not_found');
    err.status = 404;
    throw err;
  }
}

// ------------------------------------------------------------------- reads

// GET /api/admin/commission-rules — paginated list (+ scope/vehicle/driver filters).
commissionRulesRoutes.get('/commission-rules', async (req, res, next) => {
  try {
    const { status, scope, vehicle_type, driver_id, page, limit } = parseQuery(
      ruleListQuerySchema,
      req.query,
    );
    const { items, total } = await listRules({
      status: status ?? null,
      scope: scope ?? null,
      vehicleTypeDb: vehicle_type ? VEHICLE_TO_DB[vehicle_type] : null,
      driverId: driver_id ?? null,
      page,
      limit,
    });
    res.json({ ok: true, items, total, page, limit });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/commission-rules/resolve — full chain for a context.
// Registered BEFORE /:id so 'resolve' never becomes an id.
commissionRulesRoutes.get('/commission-rules/resolve', async (req, res, next) => {
  try {
    const { driver_id, vehicle_type } = parseQuery(resolveQuerySchema, req.query);
    const resolved = await resolveCommission({
      driverId: driver_id ?? null,
      vehicleTypeDb: vehicle_type ? VEHICLE_TO_DB[vehicle_type] : null,
    });
    res.json({ ok: true, ...resolved });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/commission-rules/preview — dry-run a candidate rule:
// before = live chain now, after = chain with the candidate in the pool.
// Defaults the context from the candidate (vehicle rule previews on ITS
// vehicle, driver rule on ITS driver); explicit fields win.
commissionRulesRoutes.post('/commission-rules/preview', async (req, res, next) => {
  try {
    const v = parseBody(previewSchema, req.body);
    const rule = v.rule;
    const driverId = v.driver_id ?? (rule.scope === 'driver' ? rule.driver_id : null);
    const vehicleTypeDb = v.vehicle_type
      ? VEHICLE_TO_DB[v.vehicle_type]
      : rule.scope === 'vehicle_type'
        ? VEHICLE_TO_DB[rule.vehicle_type]
        : null;
    const now = new Date();
    const before = await resolveCommission({ driverId, vehicleTypeDb, at: now });
    const existing = await activeRulesAt(now);
    const candidateRow = {
      id: Number.MAX_SAFE_INTEGER, // unsaved — wins id DESC ties, like a fresh row would
      name: rule.name,
      scope: rule.scope,
      vehicle_type: rule.scope === 'vehicle_type' ? VEHICLE_TO_DB[rule.vehicle_type] : null,
      driver_id: rule.scope === 'driver' ? rule.driver_id : null,
      commission_pct: rule.commission_pct,
      priority: rule.priority,
      effective_from: rule.effective_from ? new Date(rule.effective_from) : now,
      effective_to: rule.effective_to ? new Date(rule.effective_to) : null,
      status: rule.status,
    };
    const candidatePublic = {
      id: null,
      name: candidateRow.name,
      scope: candidateRow.scope,
      vehicle_type: rule.vehicle_type ?? null,
      driver_id: candidateRow.driver_id,
      commission_pct: candidateRow.commission_pct,
      priority: candidateRow.priority,
      effective_from: candidateRow.effective_from.toISOString(),
      effective_to: candidateRow.effective_to ? candidateRow.effective_to.toISOString() : null,
      status: candidateRow.status,
      notes: rule.notes ?? null,
      created_by: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const winner = pickRule([...existing, candidateRow], { driverId, vehicleTypeDb, at: now });
    // The profile stage sits ABOVE rules — a rule candidate can never change it.
    let after;
    if (before.source === 'driver_profile') {
      after = { commission_pct: before.commission_pct, source: 'driver_profile', rule: before.rule };
    } else if (winner) {
      after = {
        commission_pct: Number(winner.commission_pct),
        source: 'rule',
        rule: winner.id === Number.MAX_SAFE_INTEGER ? candidatePublic : toPublicRule(winner),
      };
    } else {
      after = { commission_pct: before.commission_pct, source: before.source, rule: before.rule };
    }
    res.json({
      ok: true,
      context: {
        driver_id: driverId ?? null,
        vehicle_type: vehicleTypeDb ? (VEHICLE_TO_API[vehicleTypeDb] ?? vehicleTypeDb) : null,
      },
      before: {
        commission_pct: before.commission_pct,
        source: before.source,
        rule: before.rule,
        chain: before.chain,
      },
      after,
      would_change: after.commission_pct !== before.commission_pct,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/commission-rules/:id — single rule.
commissionRulesRoutes.get('/commission-rules/:id', validateIntId, async (req, res, next) => {
  try {
    const row = await getRule(req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json({ ok: true, rule: toPublicRule(row) });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/driver-commission-profiles — paginated override rows.
commissionRulesRoutes.get('/driver-commission-profiles', async (req, res, next) => {
  try {
    const { page, limit } = parseQuery(profileListQuerySchema, req.query);
    const { rows, total } = await listProfiles({ page, limit });
    res.json({ ok: true, items: rows.map(toPublicProfile), total, page, limit });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/driver-commission-profiles/:id — one driver's override
// (profile: null = driver exists, no override row). Param MUST be named
// :id — validateIdParam reads req.params.id.
commissionRulesRoutes.get(
  '/driver-commission-profiles/:id',
  validateIdParam,
  async (req, res, next) => {
    try {
      const row = await getProfile(req.params.id);
      if (row) return res.json({ ok: true, profile: toPublicProfile(row) });
      const d = await query('SELECT id FROM drivers WHERE id = $1', [req.params.id]);
      if (d.rowCount === 0) return res.status(404).json({ ok: false, error: 'not_found' });
      res.json({ ok: true, profile: null });
    } catch (err) {
      next(err);
    }
  },
);

// ------------------------------------------------------------------ writes

// POST /api/admin/commission-rules — create a rule (scope-consistent, audited).
commissionRulesRoutes.post('/commission-rules', superOnly, async (req, res, next) => {
  try {
    const v = parseBody(ruleCreateSchema, req.body);
    if (v.driver_id) await assertDriverExists(v.driver_id);
    const r = await query(
      `INSERT INTO commission_rules
         (name, scope, vehicle_type, driver_id, commission_pct, priority,
          effective_from, effective_to, status, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING ${RULE_COLS}`,
      [
        v.name,
        v.scope,
        v.scope === 'vehicle_type' ? VEHICLE_TO_DB[v.vehicle_type] : null,
        v.driver_id ?? null,
        v.commission_pct,
        v.priority,
        v.effective_from ? new Date(v.effective_from) : new Date(),
        v.effective_to ? new Date(v.effective_to) : null,
        v.status,
        v.notes ?? null,
        req.user.id,
      ],
    );
    const row = r.rows[0];
    logAuditSafe(req.user.id, 'commission_rule.create', 'commission_rule', row.id, {
      scope: v.scope,
      commission_pct: v.commission_pct,
      priority: v.priority,
      status: v.status,
    });
    res.status(201).json({ ok: true, rule: toPublicRule(row) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/commission-rules/:id — merged-state update. A scope flip
// clears the column the old scope owned (payload may supply the new one);
// the merged object is re-validated with ruleCreateSchema so scope
// consistency + window rules judge the FINAL state, not the partial payload.
commissionRulesRoutes.patch(
  '/commission-rules/:id',
  superOnly,
  validateIntId,
  async (req, res, next) => {
    try {
      const v = parseBody(ruleUpdateSchema, req.body);
      const cur = await getRule(req.params.id);
      if (!cur) return res.status(404).json({ ok: false, error: 'not_found' });
      const scopeFlip = 'scope' in v && v.scope !== cur.scope;
      const clearsVehicle = scopeFlip && v.scope !== 'vehicle_type';
      const clearsDriver = scopeFlip && v.scope !== 'driver';
      const m = parseBody(ruleCreateSchema, {
        name: v.name ?? cur.name,
        scope: v.scope ?? cur.scope,
        // zod .optional() accepts undefined, NOT null — and the DB stores the
        // display form ('Mini Truck') while the schema wants API snake_case.
        vehicle_type:
          'vehicle_type' in v
            ? v.vehicle_type
            : clearsVehicle
              ? undefined
              : cur.vehicle_type
                ? (VEHICLE_TO_API[cur.vehicle_type] ?? cur.vehicle_type)
                : undefined,
        driver_id:
          'driver_id' in v ? v.driver_id : clearsDriver ? undefined : (cur.driver_id ?? undefined),
        // DECIMAL comes back as a string (mssql) and timestamps as Date —
        // normalize before the zod re-parse (string datetime + number pct).
        commission_pct: v.commission_pct ?? Number(cur.commission_pct),
        priority: v.priority ?? cur.priority,
        effective_from: 'effective_from' in v ? v.effective_from : (iso(cur.effective_from) ?? undefined),
        effective_to: 'effective_to' in v ? v.effective_to : (iso(cur.effective_to) ?? undefined),
        status: v.status ?? cur.status,
        notes: 'notes' in v ? v.notes : cur.notes ?? undefined,
      });
      if (m.driver_id && String(m.driver_id).toLowerCase() !== String(cur.driver_id ?? '').toLowerCase()) {
        await assertDriverExists(m.driver_id);
      }
      const set = [];
      const params = [req.params.id]; // $1
      const put = (col, val) => {
        params.push(val);
        set.push(`${col} = $${params.length}`);
      };
      put('name', m.name);
      put('scope', m.scope);
      put('vehicle_type', m.scope === 'vehicle_type' ? VEHICLE_TO_DB[m.vehicle_type] : null);
      put('driver_id', m.driver_id ?? null);
      put('commission_pct', m.commission_pct);
      put('priority', m.priority);
      put('effective_from', m.effective_from ? new Date(m.effective_from) : new Date());
      put('effective_to', m.effective_to ? new Date(m.effective_to) : null);
      put('status', m.status);
      put('notes', m.notes ?? null);
      set.push('updated_at = now()');
      const r = await query(
        `UPDATE commission_rules SET ${set.join(', ')} WHERE id = $1 RETURNING ${RULE_COLS}`,
        params,
      );
      logAuditSafe(req.user.id, 'commission_rule.update', 'commission_rule', req.params.id, {
        changed: Object.keys(v),
        before: {
          scope: cur.scope,
          commission_pct: Number(cur.commission_pct),
          status: cur.status,
          priority: cur.priority,
        },
        after: { scope: m.scope, commission_pct: m.commission_pct, status: m.status, priority: m.priority },
      });
      res.json({ ok: true, rule: toPublicRule(r.rows[0]) });
    } catch (err) {
      next(err);
    }
  },
);

// DELETE /api/admin/commission-rules/:id — hard delete; the audit row keeps
// the full before-snapshot (config data, not money — history lives in audit).
commissionRulesRoutes.delete(
  '/commission-rules/:id',
  superOnly,
  validateIntId,
  async (req, res, next) => {
    try {
      const cur = await getRule(req.params.id);
      if (!cur) return res.status(404).json({ ok: false, error: 'not_found' });
      await query('DELETE FROM commission_rules WHERE id = $1', [req.params.id]);
      logAuditSafe(req.user.id, 'commission_rule.delete', 'commission_rule', req.params.id, {
        before: toPublicRule(cur),
      });
      res.json({ ok: true, deleted: Number(req.params.id), rule: toPublicRule(cur) });
    } catch (err) {
      next(err);
    }
  },
);

// PUT /api/admin/driver-commission-profiles/:id — upsert (pct null =
// clear override, row kept so the control center shows "explicitly cleared").
commissionRulesRoutes.put(
  '/driver-commission-profiles/:id',
  superOnly,
  validateIdParam,
  async (req, res, next) => {
    try {
      const v = parseBody(profileUpdateSchema, req.body);
      await assertDriverExists(req.params.id);
      const prev = await query(
        'SELECT commission_pct, reason FROM driver_commission_profiles WHERE driver_id = $1',
        [req.params.id],
      );
      const prevPct =
        prev.rowCount > 0 && prev.rows[0].commission_pct !== null
          ? Number(prev.rows[0].commission_pct)
          : null;
      await query(
        `INSERT INTO driver_commission_profiles (driver_id, commission_pct, reason, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (driver_id) DO UPDATE
           SET commission_pct = EXCLUDED.commission_pct, reason = EXCLUDED.reason,
               updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [req.params.id, v.commission_pct, v.reason ?? null, req.user.id],
      );
      logAuditSafe(req.user.id, 'commission_profile.set', 'driver_commission_profile', req.params.id, {
        before: { commission_pct: prevPct, reason: prev.rowCount > 0 ? (prev.rows[0].reason ?? null) : null },
        after: { commission_pct: v.commission_pct, reason: v.reason ?? null },
      });
      const row = await getProfile(req.params.id);
      res.json({ ok: true, profile: toPublicProfile(row) });
    } catch (err) {
      next(err);
    }
  },
);

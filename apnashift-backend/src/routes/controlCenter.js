// Super Admin Control Center endpoints.
//   Phase C (reads):  GET  /control-center/dashboard
//                     POST /control-center/payouts/calculate   (advisory)
//   Phase D (writes): POST /control-center/payouts             (threshold split:
//                     auto-approve under the setting, otherwise stage approval)
//                     POST /control-center/approvals           (stage any entity)
//                     GET  /control-center/approvals           (queue + filters)
//                     GET  /control-center/approvals/:id
//                     POST /control-center/approvals/:id/review (approve/reject,
//                     apply-in-tx, reviewer MUST differ from requester)
//                     POST /control-center/approvals/:id/cancel (requester only)
//   Phase F (recon):  POST /control-center/reconciliation      (compute + store run)
//                     GET  /control-center/reconciliation      (run list + filters)
//                     GET  /control-center/reconciliation/:id  (detail + item counts)
//                     GET  /control-center/reconciliation/:id/items
//                     POST /control-center/reconciliation/:id/close
//                     POST /control-center/reconciliation/:id/items/:itemId/resolve
//   Phase G (setts):  GET  /control-center/settings           (+ ?category=)
//                     GET  /control-center/settings/:key
//                     GET  /control-center/settings/:key/history
//                     PUT  /control-center/settings/:key      (super, tx write)
//   Phase H (rbac):   GET  /control-center/permissions         (catalog)
//                     GET  /control-center/roles               (+ role + members)
//                     GET  /control-center/roles/:id
//                     POST /control-center/roles               (super, catalog-checked)
//                     PUT  /control-center/roles/:id           (super, replace perms)
//                     DELETE /control-center/roles/:id         (super, system -> 409)
//                     POST /control-center/roles/:id/members   (super, grant)
//                     DELETE /control-center/roles/:id/members/:adminId
//   Phase I (csv):    GET  /control-center/reports/payments.csv
//                     GET  /control-center/reports/settlements.csv
//                     GET  /control-center/reports/adjustments.csv
//                     GET  /control-center/reports/driver-balances.csv
//   Phase K (tpls):   GET  /control-center/notification-templates (+ filters)
//                     GET  /control-center/notification-templates/:key (?locale=)
//                     PUT  /control-center/notification-templates/:key (super,
//                     upsert on (key, locale) + audit)
//                     POST /control-center/notification-templates/preview
//                     (pure {{var}} render — no table access)
// Reads are admin-gated; every write is super_admin. Mounted AFTER
// adminRoutes so this router's blanket gate can never swallow
// POST /api/admin/login.
import { Router } from 'express';
import { requireAuth, requireRole, requirePermission } from '../middleware/auth.js';
import { validateIdParam } from '../utils/validate.js';
import { sendCsv } from '../utils/csv.js';
import { query } from '../db.js';
import { logAuditSafe } from '../services/audit.js';
import { toPaise } from '../services/money.js';
import { driverBalance } from '../services/payments.js';
import {
  encodeSetting,
  SETTING_DEFS,
  listSettings,
  settingHistory,
  setSetting,
} from '../services/settings.js';
import {
  settlementDashboard,
  payoutCalculate,
  settingOrDefault,
  perDriverOutstanding,
} from '../services/controlCenter.js';
import {
  stageApproval,
  getApproval,
  listApprovals,
  reviewApproval,
  cancelApproval,
  toPublicApproval,
} from '../services/approvals.js';
import {
  createReconRun,
  getRun,
  listRuns,
  itemCounts,
  listItems,
  closeRun,
  resolveItem,
  toPublicRun,
  toPublicItem,
} from '../services/reconciliation.js';
import {
  PERMISSIONS,
  isKnownPermission,
  listRoles,
  getRole,
  createRole,
  updateRole,
  deleteRole,
  grantMember,
  revokeMember,
} from '../services/permissions.js';
import {
  listTemplates,
  getTemplate,
  upsertTemplate,
  renderTemplate,
} from '../services/notificationTemplates.js';
import { runSettlementReminders } from '../services/settlementReminders.js';
import {
  parseBody,
  payoutCalculateSchema,
  settingsPutSchema,
  roleCreateSchema,
  roleUpdateSchema,
  memberGrantSchema,
  reportQuerySchema,
  reconCreateSchema,
  reconListQuerySchema,
  reconItemsQuerySchema,
  reconCloseSchema,
  reconItemResolveSchema,
  templateListQuerySchema,
  templatePutSchema,
  templatePreviewSchema,
  reminderRunSchema,
  isTemplateKeyValid,
} from '../validation/controlCenter.js';
import {
  approvalCreateSchema,
  approvalReviewSchema,
  approvalListQuerySchema,
  payoutCreateSchema,
  payoutPayloadSchema,
  adjustmentPayloadSchema,
  settingPayloadSchema,
} from '../validation/approvals.js';
import { ruleCreateSchema, profileUpdateSchema } from '../validation/commissionRules.js';
import { parseQuery } from '../validation/payments.js';

export const controlCenterRoutes = Router();

const superOnly = requireRole('super_admin');
controlCenterRoutes.use(requireAuth, requireRole('admin'));

// ----------------------------------------------------------------- Phase C

controlCenterRoutes.get(
  '/control-center/dashboard',
  requirePermission('ledger.read'),
  async (req, res, next) => {
  try {
    const dashboard = await settlementDashboard();
    res.json({ ok: true, ...dashboard });
  } catch (err) {
    next(err);
  }
});

controlCenterRoutes.post('/control-center/payouts/calculate', async (req, res, next) => {
  try {
    const body = parseBody(payoutCalculateSchema, req.body);
    const driver = await query(
      'SELECT id, name, phone, vehicle_type FROM drivers WHERE id = $1',
      [body.driver_id],
    );
    if (driver.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'driver_not_found' });
    }
    const result = await payoutCalculate(driver.rows[0], {
      amountRs: body.amount_rs,
      method: body.method,
      referenceNo: body.reference_no,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

// ----------------------------------------------------------------- Phase D

// POST /control-center/payouts — initiate a payout. Under the
// auto_approve_threshold_paise setting the payout is created directly
// (status 'submitted', no approval row); above it — or when the threshold
// is 0 — the request is staged as a pending approval instead.
controlCenterRoutes.post('/control-center/payouts', superOnly, async (req, res, next) => {
  try {
    const body = parseBody(payoutCreateSchema, req.body);
    const driver = await query('SELECT id FROM drivers WHERE id = $1', [body.driver_id]);
    if (driver.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'driver_not_found' });
    }
    const balance = await driverBalance(query, body.driver_id);
    const amountPaise = toPaise(body.amount_rs);
    if (amountPaise > balance.outstanding_paise) {
      return res.status(409).json({
        ok: false,
        error: 'exceeds_outstanding',
        amount_rs: body.amount_rs,
        outstanding_rs: balance.outstanding_rs,
      });
    }
    const threshold = Number(
      await settingOrDefault('settlement.auto_approve_threshold_paise', 0),
    );
    const requiresApproval = !(threshold > 0 && amountPaise <= threshold);
    if (!requiresApproval) {
      const r = await query(
        `INSERT INTO payout_transactions
           (driver_id, amount_paise, method, reference_no, initiated_by, status)
         VALUES ($1, $2, $3, $4, $5, 'submitted')
         RETURNING id`,
        [body.driver_id, amountPaise, body.method, body.reference_no ?? null, req.user.id],
      );
      logAuditSafe(req.user.id, 'payout.initiate', 'payout_transaction', r.rows[0].id, {
        mode: 'auto',
        amount_paise: amountPaise,
        method: body.method,
        threshold_paise: threshold,
      });
      return res.status(201).json({
        ok: true,
        mode: 'auto',
        threshold_paise: threshold,
        payout: {
          id: String(r.rows[0].id),
          driver_id: body.driver_id,
          amount_paise: amountPaise,
          amount_rs: body.amount_rs,
          method: body.method,
          reference_no: body.reference_no ?? null,
          status: 'submitted',
        },
      });
    }
    const approval = await stageApproval({
      entityType: 'payout',
      action: 'initiate',
      payload: {
        driver_id: body.driver_id,
        amount_rs: body.amount_rs,
        method: body.method,
        reference_no: body.reference_no ?? null,
      },
      amountPaise,
      driverId: body.driver_id,
      requestedBy: req.user.id,
    });
    logAuditSafe(req.user.id, 'approval.create', 'settlement_approval', approval.id, {
      entity_type: 'payout',
      action: 'initiate',
      amount_paise: amountPaise,
      mode: 'staged',
    });
    return res.status(201).json({
      ok: true,
      mode: 'approval',
      threshold_paise: threshold,
      approval: toPublicApproval(approval),
    });
  } catch (err) {
    next(err);
  }
});

// POST /control-center/approvals — stage a request (maker side). Payload
// schema + cross-checks (driver/payment existence, outstanding guard,
// settings encode) all run BEFORE the row exists: a pending approval is
// always something a checker can apply as-is.
controlCenterRoutes.post('/control-center/approvals', superOnly, async (req, res, next) => {
  try {
    const body = parseBody(approvalCreateSchema, req.body);
    let stage;
    switch (body.entity_type) {
      case 'payout': {
        const p = parseBody(payoutPayloadSchema, body.payload);
        const d = await query('SELECT id FROM drivers WHERE id = $1', [p.driver_id]);
        if (d.rowCount === 0) {
          return res.status(404).json({ ok: false, error: 'driver_not_found' });
        }
        const balance = await driverBalance(query, p.driver_id);
        const amountPaise = toPaise(p.amount_rs);
        if (amountPaise > balance.outstanding_paise) {
          return res.status(409).json({
            ok: false,
            error: 'exceeds_outstanding',
            amount_rs: p.amount_rs,
            outstanding_rs: balance.outstanding_rs,
          });
        }
        stage = {
          entityType: 'payout',
          action: 'initiate',
          payload: {
            driver_id: p.driver_id,
            amount_rs: p.amount_rs,
            method: p.method,
            reference_no: p.reference_no ?? null,
          },
          amountPaise,
          driverId: p.driver_id,
          requestedBy: req.user.id,
        };
        break;
      }
      case 'payment_adjustment': {
        const p = parseBody(adjustmentPayloadSchema, body.payload);
        const pay = await query('SELECT driver_id FROM payments WHERE id = $1', [p.payment_id]);
        if (pay.rowCount === 0) {
          return res.status(404).json({ ok: false, error: 'payment_not_found' });
        }
        stage = {
          entityType: 'payment_adjustment',
          action: 'create',
          payload: p,
          driverId: pay.rows[0].driver_id ?? null,
          requestedBy: req.user.id,
        };
        break;
      }
      case 'commission_rule': {
        const p = parseBody(ruleCreateSchema, body.payload);
        if (p.driver_id) {
          const d = await query('SELECT id FROM drivers WHERE id = $1', [p.driver_id]);
          if (d.rowCount === 0) {
            return res.status(404).json({ ok: false, error: 'driver_not_found' });
          }
        }
        stage = {
          entityType: 'commission_rule',
          action: 'create',
          payload: p,
          driverId: p.driver_id ?? null,
          requestedBy: req.user.id,
        };
        break;
      }
      case 'commission_profile': {
        const p = parseBody(profileUpdateSchema, body.payload);
        const d = await query('SELECT id FROM drivers WHERE id = $1', [body.driver_id]);
        if (d.rowCount === 0) {
          return res.status(404).json({ ok: false, error: 'driver_not_found' });
        }
        stage = {
          entityType: 'commission_profile',
          action: 'set',
          payload: p,
          driverId: body.driver_id,
          requestedBy: req.user.id,
        };
        break;
      }
      case 'admin_setting': {
        const p = parseBody(settingPayloadSchema, body.payload);
        // Same validator setSettingTx uses — bad values 400 at STAGE time.
        encodeSetting(p.key, p.raw);
        stage = {
          entityType: 'admin_setting',
          action: 'set',
          payload: p,
          requestedBy: req.user.id,
        };
        break;
      }
      default:
        return res.status(400).json({ ok: false, error: 'unsupported_entity_type' });
    }
    const approval = await stageApproval(stage);
    logAuditSafe(req.user.id, 'approval.create', 'settlement_approval', approval.id, {
      entity_type: body.entity_type,
      action: body.action,
      amount_paise: stage.amountPaise ?? null,
    });
    res.status(201).json({ ok: true, approval: toPublicApproval(approval) });
  } catch (err) {
    next(err);
  }
});

// GET /control-center/approvals — review queue (+ entity/status/driver filters).
controlCenterRoutes.get('/control-center/approvals', async (req, res, next) => {
  try {
    const { status, entity_type, driver_id, requested_by, page, limit } = parseQuery(
      approvalListQuerySchema,
      req.query,
    );
    const { items, total } = await listApprovals({
      status: status ?? null,
      entityType: entity_type ?? null,
      driverId: driver_id ?? null,
      requestedBy: requested_by ?? null,
      page,
      limit,
    });
    res.json({ ok: true, items, total, page, limit });
  } catch (err) {
    next(err);
  }
});

// GET /control-center/approvals/:id — one request.
controlCenterRoutes.get('/control-center/approvals/:id', validateIdParam, async (req, res, next) => {
  try {
    const row = await getApproval(req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json({ ok: true, approval: toPublicApproval(row) });
  } catch (err) {
    next(err);
  }
});

// POST /control-center/approvals/:id/review — checker side. approve applies
// the payload in the SAME transaction that flips the status (failed apply =
// still pending); reject needs a note. Reviewer = requester is a DB-level
// constraint AND pre-checked here (409 self_review).
controlCenterRoutes.post(
  '/control-center/approvals/:id/review',
  superOnly,
  validateIdParam,
  async (req, res, next) => {
    try {
      const body = parseBody(approvalReviewSchema, req.body);
      const out = await reviewApproval({
        id: req.params.id,
        decision: body.decision,
        reviewNote: body.review_note,
        reviewerId: req.user.id,
      });
      logAuditSafe(
        req.user.id,
        body.decision === 'approve' ? 'approval.approve' : 'approval.reject',
        'settlement_approval',
        req.params.id,
        {
          entity_type: out.approval.entity_type,
          entity_id: out.approval.entity_id,
          result: out.result,
        },
      );
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/approvals/:id/cancel — requester withdraws a pending
// request (checker never cancels; they reject with a note).
controlCenterRoutes.post(
  '/control-center/approvals/:id/cancel',
  superOnly,
  validateIdParam,
  async (req, res, next) => {
    try {
      const approval = await cancelApproval({
        id: req.params.id,
        requesterId: req.user.id,
      });
      logAuditSafe(req.user.id, 'approval.cancel', 'settlement_approval', req.params.id, {
        entity_type: approval.entity_type,
      });
      res.json({ ok: true, approval });
    } catch (err) {
      next(err);
    }
  },
);

// ----------------------------------------------------------------- Phase F
// Reconciliation: reads (runs/items) are admin; create/close/resolve are
// super_admin writes. Runs are MSSQL-only tables — the service degrades
// reads to empty/404 when they are absent.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /control-center/reconciliation — compare expected (payments ledger
// over the period) vs actual (uploaded statement rows); items + run status
// are computed in one transaction.
controlCenterRoutes.post(
  '/control-center/reconciliation',
  superOnly,
  async (req, res, next) => {
    try {
      const body = parseBody(reconCreateSchema, req.body);
      const out = await createReconRun({
        source: body.source,
        periodStart: body.period_start,
        periodEnd: body.period_end,
        paymentMethod: body.payment_method ?? null,
        tolerancePaise: body.tolerance_paise ?? null,
        notes: body.notes ?? null,
        rows: body.rows,
        createdBy: req.user.id,
      });
      logAuditSafe(req.user.id, 'reconciliation.create', 'payment_reconciliation', out.run.id, {
        source: body.source,
        period_start: body.period_start,
        period_end: body.period_end,
        status: out.run.status,
        items_created: out.itemCount,
        variance_paise: Number(out.run.variance_paise),
      });
      res.status(201).json({
        ok: true,
        run: toPublicRun(out.run),
        items_created: out.itemCount,
      });
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/reconciliation — run list (+ status/source filters).
controlCenterRoutes.get('/control-center/reconciliation', async (req, res, next) => {
  try {
    const { status, source, page, limit } = parseQuery(reconListQuerySchema, req.query);
    const { items, total } = await listRuns({
      status: status ?? null,
      source: source ?? null,
      page,
      limit,
    });
    res.json({ ok: true, items, total, page, limit });
  } catch (err) {
    next(err);
  }
});

// GET /control-center/reconciliation/:id — run detail + item counts.
controlCenterRoutes.get(
  '/control-center/reconciliation/:id',
  validateIdParam,
  async (req, res, next) => {
    try {
      const run = await getRun(req.params.id);
      if (!run) return res.status(404).json({ ok: false, error: 'not_found' });
      const counts = await itemCounts(run.id);
      res.json({ ok: true, run: toPublicRun(run), item_counts: counts });
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/reconciliation/:id/items — item journal (+ filters).
controlCenterRoutes.get(
  '/control-center/reconciliation/:id/items',
  validateIdParam,
  async (req, res, next) => {
    try {
      const run = await getRun(req.params.id);
      if (!run) return res.status(404).json({ ok: false, error: 'not_found' });
      const { status, page, limit } = parseQuery(reconItemsQuerySchema, req.query);
      const { items, total } = await listItems(run.id, {
        status: status ?? null,
        page,
        limit,
      });
      res.json({ ok: true, items, total, page, limit });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/reconciliation/:id/close — freeze a run.
controlCenterRoutes.post(
  '/control-center/reconciliation/:id/close',
  superOnly,
  validateIdParam,
  async (req, res, next) => {
    try {
      const body = parseBody(reconCloseSchema, req.body);
      const out = await closeRun({
        id: req.params.id,
        notes: body.notes ?? null,
        adminId: req.user.id,
      });
      if (out.error) {
        return res
          .status(out.error === 'not_found' ? 404 : 409)
          .json({ ok: false, error: out.error });
      }
      logAuditSafe(req.user.id, 'reconciliation.close', 'payment_reconciliation', out.run.id, {
        status: out.run.status,
        variance_paise: Number(out.run.variance_paise),
      });
      res.json({ ok: true, run: toPublicRun(out.run) });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/reconciliation/:id/items/:itemId/resolve — mark one
// discrepancy line resolved (notes required); frozen runs reject (409).
controlCenterRoutes.post(
  '/control-center/reconciliation/:id/items/:itemId/resolve',
  superOnly,
  validateIdParam,
  async (req, res, next) => {
    try {
      if (!UUID_RE.test(req.params.itemId ?? '')) {
        return res.status(404).json({ ok: false, error: 'not_found' });
      }
      const body = parseBody(reconItemResolveSchema, req.body);
      const out = await resolveItem({
        runId: req.params.id,
        itemId: req.params.itemId,
        notes: body.notes,
      });
      if (out.error) {
        const notFound = out.error === 'not_found' || out.error === 'item_not_found';
        return res
          .status(notFound ? 404 : 409)
          .json({ ok: false, error: out.error });
      }
      logAuditSafe(req.user.id, 'reconciliation.resolve', 'reconciliation_item', out.item.id, {
        reconciliation_id: req.params.id,
        previous_status: out.item.status,
        variance_paise: Number(out.item.variance_paise),
      });
      res.json({ ok: true, item: toPublicItem(out.item) });
    } catch (err) {
      next(err);
    }
  },
);

// ----------------------------------------------------------------- Phase G
// Settings center: registry-backed reads (admin) + direct super-admin writes
// with in-tx history/audit. Staged setting changes already exist via
// POST /approvals (entity admin_setting) — this is the immediate path.
// Unknown keys: GET -> 404 (resource), PUT -> 400 unknown_setting
// (encodeSetting's registry gate, validated before any table access).

// GET /control-center/settings — all registered settings (+ ?category=).
controlCenterRoutes.get(
  '/control-center/settings',
  requirePermission('settings.read'),
  async (req, res, next) => {
    try {
      const category = typeof req.query.category === 'string' ? req.query.category : null;
      const items = await listSettings(category);
      res.json({ ok: true, items, total: items.length });
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/settings/:key — one setting.
controlCenterRoutes.get(
  '/control-center/settings/:key',
  requirePermission('settings.read'),
  async (req, res, next) => {
    try {
      if (!SETTING_DEFS[req.params.key]) {
        return res.status(404).json({ ok: false, error: 'not_found' });
      }
      const items = await listSettings(null);
      res.json({ ok: true, setting: items.find((s) => s.key === req.params.key) });
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/settings/:key/history — append-only change history.
controlCenterRoutes.get(
  '/control-center/settings/:key/history',
  requirePermission('settings.read'),
  async (req, res, next) => {
    try {
      if (!SETTING_DEFS[req.params.key]) {
        return res.status(404).json({ ok: false, error: 'not_found' });
      }
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const items = await settingHistory(req.params.key, limit);
      res.json({ ok: true, items, total: items.length });
    } catch (err) {
      next(err);
    }
  },
);

// PUT /control-center/settings/:key — validate + upsert + history + audit
// in one transaction (setSetting convenience wrapper owns BEGIN/COMMIT).
controlCenterRoutes.put(
  '/control-center/settings/:key',
  superOnly,
  async (req, res, next) => {
    try {
      const body = parseBody(settingsPutSchema, req.body);
      const setting = await setSetting(req.params.key, body.value, req.user.id);
      res.json({ ok: true, setting });
    } catch (err) {
      next(err);
    }
  },
);

// ----------------------------------------------------------------- Phase H
// Roles/permissions: catalog + role CRUD + membership. admin_roles.id is
// INT (identity) so :id is numeric here — non-numeric/unknown -> 404.
// Writes are super_admin and land in admin_audit_logs (before/after
// snapshots); reads are admin-tier (the same requireRole('admin') gate).
// requirePermission('settings.read') / ('ledger.read') already sit on the
// settings + dashboard reads above — granting a scoped role is what turns
// those gates on for a tier admin (opt-in enforcement).

function requireNumericId(req, res, next) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  req.roleId = id;
  next();
}

// GET /control-center/permissions — the canonical permission catalog.
controlCenterRoutes.get('/control-center/permissions', async (req, res, next) => {
  try {
    res.json({ ok: true, items: PERMISSIONS, total: PERMISSIONS.length });
  } catch (err) {
    next(err);
  }
});

// GET /control-center/roles — roles + permissions + member ids.
controlCenterRoutes.get('/control-center/roles', async (req, res, next) => {
  try {
    const items = await listRoles();
    res.json({ ok: true, items, total: items.length });
  } catch (err) {
    next(err);
  }
});

// GET /control-center/roles/:id — one role.
controlCenterRoutes.get(
  '/control-center/roles/:id',
  requireNumericId,
  async (req, res, next) => {
    try {
      const role = await getRole(req.roleId);
      if (!role) return res.status(404).json({ ok: false, error: 'not_found' });
      res.json({ ok: true, role });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/roles — create a custom role. Catalog check runs
// BEFORE any table access (400 unknown_permission carries the bad keys).
controlCenterRoutes.post('/control-center/roles', superOnly, async (req, res, next) => {
  try {
    const body = parseBody(roleCreateSchema, req.body);
    const bad = body.permissions.filter((p) => !isKnownPermission(p));
    if (bad.length > 0) {
      return res.status(400).json({ ok: false, error: 'unknown_permission', permissions: bad });
    }
    const out = await createRole({
      name: body.name,
      description: body.description ?? null,
      permissions: body.permissions,
      createdBy: req.user.id,
    });
    if (out.error === 'role_exists') {
      return res.status(409).json({ ok: false, error: 'role_exists', role_id: out.role_id });
    }
    res.status(201).json({ ok: true, role: out.role });
  } catch (err) {
    next(err);
  }
});

// PUT /control-center/roles/:id — replace description and/or permissions.
controlCenterRoutes.put(
  '/control-center/roles/:id',
  superOnly,
  requireNumericId,
  async (req, res, next) => {
    try {
      const body = parseBody(roleUpdateSchema, req.body);
      if (body.permissions !== undefined) {
        const bad = body.permissions.filter((p) => !isKnownPermission(p));
        if (bad.length > 0) {
          return res
            .status(400)
            .json({ ok: false, error: 'unknown_permission', permissions: bad });
        }
      }
      const out = await updateRole({
        id: req.roleId,
        description: body.description,
        permissions: body.permissions,
        actorId: req.user.id,
      });
      if (out.error) {
        return res.status(404).json({ ok: false, error: out.error });
      }
      res.json({ ok: true, role: out.role });
    } catch (err) {
      next(err);
    }
  },
);

// DELETE /control-center/roles/:id — custom roles only (system -> 409).
controlCenterRoutes.delete(
  '/control-center/roles/:id',
  superOnly,
  requireNumericId,
  async (req, res, next) => {
    try {
      const out = await deleteRole(req.roleId, req.user.id);
      if (out.error) {
        const status = out.error === 'system_role' ? 409 : 404;
        return res.status(status).json({ ok: false, error: out.error });
      }
      res.json({ ok: true, role: out.role });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/roles/:id/members — grant the role to an admin.
controlCenterRoutes.post(
  '/control-center/roles/:id/members',
  superOnly,
  requireNumericId,
  async (req, res, next) => {
    try {
      const body = parseBody(memberGrantSchema, req.body);
      const out = await grantMember({
        roleId: req.roleId,
        adminId: body.admin_id,
        grantedBy: req.user.id,
      });
      if (out.error) {
        const status = out.error === 'already_member' ? 409 : 404;
        return res.status(status).json({ ok: false, error: out.error });
      }
      res.json({ ok: true, role: out.role });
    } catch (err) {
      next(err);
    }
  },
);

// DELETE /control-center/roles/:id/members/:adminId — revoke the grant.
controlCenterRoutes.delete(
  '/control-center/roles/:id/members/:adminId',
  superOnly,
  requireNumericId,
  async (req, res, next) => {
    try {
      if (!UUID_RE.test(req.params.adminId ?? '')) {
        return res.status(404).json({ ok: false, error: 'not_found' });
      }
      const out = await revokeMember({
        roleId: req.roleId,
        adminId: req.params.adminId,
        actorId: req.user.id,
      });
      if (out.error) {
        return res.status(404).json({ ok: false, error: out.error });
      }
      res.json({ ok: true, role: out.role });
    } catch (err) {
      next(err);
    }
  },
);

// ----------------------------------------------------------------- Phase I
// CSV report exports: flat journals as file attachments (CRLF rows, RFC-4180
// escaping via utils/csv.js). Ranges are day-inclusive in UTC and default to
// the trailing 30 days (same window as GET /reports/summary, untouched).
// A hard row cap keeps a runaway export from buffering the whole ledger.
// All four are admin-tier + requirePermission('reports.read') (opt-in RBAC).

const REPORT_ROW_LIMIT = 10000;

function reportRange({ from, to }) {
  const toDate = to ? new Date(`${to}T00:00:00.000Z`) : new Date();
  const fromDate = from
    ? new Date(`${from}T00:00:00.000Z`)
    : new Date(toDate.getTime() - 29 * 86400000);
  return {
    start: fromDate.toISOString(),
    end: new Date(toDate.getTime() + 86400000).toISOString(),
    from: fromDate.toISOString().slice(0, 10),
    to: toDate.toISOString().slice(0, 10),
  };
}

function ts(value) {
  return value instanceof Date ? value.toISOString() : (value ?? '');
}

// GET /control-center/reports/payments.csv — payment ledger for a range.
controlCenterRoutes.get(
  '/control-center/reports/payments.csv',
  requirePermission('reports.read'),
  async (req, res, next) => {
    try {
      const q = parseQuery(reportQuerySchema, req.query);
      const range = reportRange(q);
      const params = [range.start, range.end];
      let extra = '';
      if (q.driver_id) {
        params.push(q.driver_id);
        extra += ` AND p.driver_id = $${params.length}`;
      }
      if (q.payment_method) {
        params.push(q.payment_method);
        extra += ` AND p.payment_method = $${params.length}`;
      }
      const r = await query(
        `SELECT p.id, p.booking_id, p.driver_id, d.name AS driver_name,
                p.gross_amount, p.platform_commission, p.driver_earning,
                p.settled_amount, p.payment_status, p.settlement_status,
                p.payment_method, p.created_at
           FROM payments p
           JOIN drivers d ON d.id = p.driver_id
          WHERE p.created_at >= $1 AND p.created_at < $2${extra}
          ORDER BY p.created_at DESC, p.id DESC
          LIMIT ${REPORT_ROW_LIMIT}`,
        params,
      );
      const rows = r.rows.map((p) => ({
        payment_id: p.id,
        booking_id: p.booking_id,
        driver_id: p.driver_id,
        driver_name: p.driver_name,
        gross_rs: Number(p.gross_amount),
        commission_rs: Number(p.platform_commission),
        earning_rs: Number(p.driver_earning),
        settled_rs: Number(p.settled_amount),
        payment_status: p.payment_status,
        settlement_status: p.settlement_status,
        payment_method: p.payment_method,
        created_at: ts(p.created_at),
      }));
      sendCsv(
        res,
        `payments_${range.from}_${range.to}.csv`,
        [
          ['payment_id', 'payment_id'],
          ['booking_id', 'booking_id'],
          ['driver_id', 'driver_id'],
          ['driver_name', 'driver_name'],
          ['gross_rs', 'gross_rs'],
          ['commission_rs', 'commission_rs'],
          ['earning_rs', 'earning_rs'],
          ['settled_rs', 'settled_rs'],
          ['payment_status', 'payment_status'],
          ['settlement_status', 'settlement_status'],
          ['payment_method', 'payment_method'],
          ['created_at', 'created_at'],
        ],
        rows,
      );
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/reports/settlements.csv — settled payouts journal.
controlCenterRoutes.get(
  '/control-center/reports/settlements.csv',
  requirePermission('reports.read'),
  async (req, res, next) => {
    try {
      const q = parseQuery(reportQuerySchema, req.query);
      const range = reportRange(q);
      const params = [range.start, range.end];
      let extra = '';
      if (q.driver_id) {
        params.push(q.driver_id);
        extra += ` AND s.driver_id = $${params.length}`;
      }
      const r = await query(
        `SELECT s.id, s.driver_id, d.name AS driver_name, s.amount, s.method,
                s.reference_no, s.notes, s.settled_at
           FROM settlements s
           LEFT JOIN drivers d ON d.id = s.driver_id
          WHERE s.settled_at >= $1 AND s.settled_at < $2${extra}
          ORDER BY s.settled_at DESC, s.id DESC
          LIMIT ${REPORT_ROW_LIMIT}`,
        params,
      );
      const rows = r.rows.map((s) => ({
        settlement_id: s.id,
        driver_id: s.driver_id,
        driver_name: s.driver_name ?? '',
        amount_rs: Number(s.amount),
        method: s.method,
        reference_no: s.reference_no ?? '',
        notes: s.notes ?? '',
        settled_at: ts(s.settled_at),
      }));
      sendCsv(
        res,
        `settlements_${range.from}_${range.to}.csv`,
        [
          ['settlement_id', 'settlement_id'],
          ['driver_id', 'driver_id'],
          ['driver_name', 'driver_name'],
          ['amount_rs', 'amount_rs'],
          ['method', 'method'],
          ['reference_no', 'reference_no'],
          ['notes', 'notes'],
          ['settled_at', 'settled_at'],
        ],
        rows,
      );
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/reports/adjustments.csv — adjustment journal (Phase E
// GET /adjustments JSON twin for exports).
controlCenterRoutes.get(
  '/control-center/reports/adjustments.csv',
  requirePermission('reports.read'),
  async (req, res, next) => {
    try {
      const q = parseQuery(reportQuerySchema, req.query);
      const range = reportRange(q);
      const params = [range.start, range.end];
      let extra = '';
      if (q.payment_id) {
        params.push(q.payment_id);
        extra += ` AND a.payment_id = $${params.length}`;
      }
      if (q.driver_id) {
        params.push(q.driver_id);
        extra += ` AND p.driver_id = $${params.length}`;
      }
      const r = await query(
        `SELECT a.id, a.payment_id, p.driver_id, d.name AS driver_name,
                a.commission_delta_paise, a.earning_delta_paise, a.reason,
                a.admin_id, a.created_at
           FROM payment_adjustments a
           JOIN payments p ON p.id = a.payment_id
           LEFT JOIN drivers d ON d.id = p.driver_id
          WHERE a.created_at >= $1 AND a.created_at < $2${extra}
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT ${REPORT_ROW_LIMIT}`,
        params,
      );
      const rows = r.rows.map((a) => ({
        adjustment_id: a.id,
        payment_id: a.payment_id,
        driver_id: a.driver_id,
        driver_name: a.driver_name ?? '',
        commission_delta_paise: Number(a.commission_delta_paise),
        earning_delta_paise: Number(a.earning_delta_paise),
        reason: a.reason,
        admin_id: a.admin_id ?? '',
        created_at: ts(a.created_at),
      }));
      sendCsv(
        res,
        `adjustments_${range.from}_${range.to}.csv`,
        [
          ['adjustment_id', 'adjustment_id'],
          ['payment_id', 'payment_id'],
          ['driver_id', 'driver_id'],
          ['driver_name', 'driver_name'],
          ['commission_delta_paise', 'commission_delta_paise'],
          ['earning_delta_paise', 'earning_delta_paise'],
          ['reason', 'reason'],
          ['admin_id', 'admin_id'],
          ['created_at', 'created_at'],
        ],
        rows,
      );
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/reports/driver-balances.csv — outstanding per driver
// (the dashboard's derivation, exported flat; no date window).
controlCenterRoutes.get(
  '/control-center/reports/driver-balances.csv',
  requirePermission('reports.read'),
  async (req, res, next) => {
    try {
      const range = reportRange({});
      const balances = await perDriverOutstanding();
      const rows = balances.map((b) => ({
        driver_id: b.driver_id,
        driver_name: b.driver_name,
        phone: b.phone,
        vehicle_type: b.vehicle_type,
        commission_rs: b.commission_rs,
        settled_rs: b.settled_rs,
        outstanding_rs: b.outstanding_rs,
      }));
      sendCsv(
        res,
        `driver-balances_${range.from}_${range.to}.csv`,
        [
          ['driver_id', 'driver_id'],
          ['driver_name', 'driver_name'],
          ['phone', 'phone'],
          ['vehicle_type', 'vehicle_type'],
          ['commission_rs', 'commission_rs'],
          ['settled_rs', 'settled_rs'],
          ['outstanding_rs', 'outstanding_rs'],
        ],
        rows,
      );
    } catch (err) {
      next(err);
    }
  },
);

// ----------------------------------------------------------------- Phase K
// Notification templates: CRUD-lite over db/mssql/013. Reads are admin
// (guarded: empty/404 when the MSSQL-only table is absent on CI's PG);
// PUT is super_admin — single-statement upsert on (key, locale) + audit row.
// POST /preview is a pure render (no table access) so the UI can show the
// filled message before saving.

// GET /control-center/notification-templates — list + optional filters
// (?key=&channel=&locale=&active=true|false).
controlCenterRoutes.get(
  '/control-center/notification-templates',
  async (req, res, next) => {
    try {
      const { key, channel, locale, active } = parseQuery(
        templateListQuerySchema,
        req.query,
      );
      const items = await listTemplates({
        key,
        channel,
        locale,
        active: active === undefined ? undefined : active === 'true',
      });
      res.json({ ok: true, items, total: items.length });
    } catch (err) {
      next(err);
    }
  },
);

// GET /control-center/notification-templates/:key — one template
// (?locale=, default 'en'). Unknown key/locale -> 404.
controlCenterRoutes.get(
  '/control-center/notification-templates/:key',
  async (req, res, next) => {
    try {
      const { locale } = parseQuery(
        templateListQuerySchema.pick({ locale: true }),
        req.query,
      );
      const template = await getTemplate(req.params.key, locale ?? 'en');
      if (!template) {
        return res.status(404).json({ ok: false, error: 'not_found' });
      }
      res.json({ ok: true, template });
    } catch (err) {
      next(err);
    }
  },
);

// PUT /control-center/notification-templates/:key — create or update the
// (key, locale) row. Path key is gated before the body so a malformed key
// never reaches the upsert.
controlCenterRoutes.put(
  '/control-center/notification-templates/:key',
  superOnly,
  async (req, res, next) => {
    try {
      if (!isTemplateKeyValid(req.params.key)) {
        return res.status(400).json({ ok: false, error: 'invalid_template_key' });
      }
      const body = parseBody(templatePutSchema, req.body);
      const template = await upsertTemplate(
        {
          key: req.params.key,
          channel: body.channel,
          title: body.title ?? null,
          body: body.body,
          locale: body.locale,
          isActive: body.is_active,
        },
        req.user.id,
      );
      logAuditSafe(req.user.id, 'template.update', 'notification_template', template.id, {
        key: template.key,
        locale: template.locale,
        channel: template.channel,
        is_active: template.is_active,
      });
      res.json({ ok: true, template });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/notification-templates/preview — render the provided
// title/body with {{var}} substitution. Pure: no template row is read, so
// this works even where notification_templates does not exist.
controlCenterRoutes.post(
  '/control-center/notification-templates/preview',
  async (req, res, next) => {
    try {
      const body = parseBody(templatePreviewSchema, req.body);
      const vars = body.vars ?? {};
      res.json({
        ok: true,
        title: renderTemplate(body.title ?? null, vars),
        body: renderTemplate(body.body, vars),
      });
    } catch (err) {
      next(err);
    }
  },
);

// POST /control-center/reminders/settlement/run — Phase L: dispatch the
// settlement.due reminder to every driver with an outstanding balance.
// Honours the notifications.settlement_reminder_enabled master switch and
// skips cleanly when the template is missing/inactive. {dry_run:true} reports
// would-be sends without writing a row.
controlCenterRoutes.post(
  '/control-center/reminders/settlement/run',
  superOnly,
  async (req, res, next) => {
    try {
      const body = parseBody(reminderRunSchema, req.body ?? {});
      const result = await runSettlementReminders({
        actorId: req.user.id,
        dryRun: body.dry_run,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);


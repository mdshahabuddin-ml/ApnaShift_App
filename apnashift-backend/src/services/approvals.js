// Maker-checker approval workflow (Phase D). Every money-moving or config
// request is STAGED in settlement_approvals (pending), reviewed by a
// DIFFERENT super_admin, and applied atomically — review + apply share one
// transaction so a failed apply leaves the request pending (checker retries
// or rejects; nothing half-happens). Supported apply dispatch:
//   payout                -> payout_transactions row (status 'approved')
//   admin_setting         -> setSettingTx (value + history + audit)
//   payment_adjustment    -> payment_adjustments row (reviewer recorded)
//   commission_rule       -> commission_rules INSERT (creator = requester)
//   commission_profile    -> driver_commission_profiles upsert
// Constraint settlement_approvals.approvals_reviewer_ck (reviewer <> requester)
// is double-guarded here in JS before the UPDATE.
import { pool, query } from '../db.js';
import { paiseToRs } from './money.js';
import { adjustPaymentTx } from './payments.js';
import { setSettingTx } from './settings.js';
import { VEHICLE_TO_DB } from '../validation/auth.js';

function httpErr(status, error) {
  const e = new Error(error);
  e.status = status;
  return e;
}

function iso(v) {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// payload: jsonb on PG (object), NVARCHAR(MAX) JSON on mssql (string).
function parsePayload(p) {
  if (typeof p === 'string') {
    try {
      return JSON.parse(p);
    } catch {
      return {};
    }
  }
  return p ?? {};
}

export function toPublicApproval(r) {
  const amountPaise = r.amount_paise == null ? null : Number(r.amount_paise);
  return {
    id: r.id,
    entity_type: r.entity_type,
    entity_id: r.entity_id ?? null,
    action: r.action,
    payload: parsePayload(r.payload),
    amount_paise: amountPaise,
    amount_rs: amountPaise == null ? null : paiseToRs(amountPaise),
    driver_id: r.driver_id ?? null,
    status: r.status,
    requested_by: r.requested_by ?? null,
    requested_at: iso(r.requested_at),
    reviewed_by: r.reviewed_by ?? null,
    reviewed_at: iso(r.reviewed_at),
    review_note: r.review_note ?? null,
    created_at: iso(r.created_at),
  };
}

// ------------------------------------------------------------------ staging

export async function stageApproval({
  entityType,
  action,
  payload,
  amountPaise = null,
  driverId = null,
  requestedBy,
}) {
  const r = await query(
    `INSERT INTO settlement_approvals
       (entity_type, entity_id, action, payload, amount_paise, driver_id, status, requested_by)
     VALUES ($1, NULL, $2, $3, $4, $5, 'pending', $6)
     RETURNING id`,
    [entityType, action, JSON.stringify(payload), amountPaise, driverId, requestedBy],
  );
  return getApproval(r.rows[0].id);
}

// -------------------------------------------------------------------- reads

export async function getApproval(id) {
  const r = await query('SELECT * FROM settlement_approvals WHERE id = $1', [id]);
  return r.rowCount > 0 ? r.rows[0] : null;
}

export async function listApprovals({
  status = null,
  entityType = null,
  driverId = null,
  requestedBy = null,
  page,
  limit,
}) {
  const conds = [];
  const params = [];
  const add = (col, val) => {
    params.push(val);
    conds.push(`${col} = $${params.length}`);
  };
  if (status) add('a.status', status);
  if (entityType) add('a.entity_type', entityType);
  if (driverId) add('a.driver_id', driverId);
  if (requestedBy) add('a.requested_by', requestedBy);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const offset = (page - 1) * limit;
  const [rows, count] = await Promise.all([
    query(
      `SELECT a.* FROM settlement_approvals a ${where}
        ORDER BY a.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    ),
    query(`SELECT COUNT(*) AS n FROM settlement_approvals a ${where}`, params),
  ]);
  return { items: rows.rows.map(toPublicApproval), total: Number(count.rows[0].n) };
}

// ------------------------------------------------------------------- review

// Apply dispatch — runs INSIDE the review transaction (client-scoped).
// Anything thrown here rolls back review + apply together.
const APPLY = {
  payout: async (client, a) => {
    const p = parsePayload(a.payload);
    const r = await client.query(
      `INSERT INTO payout_transactions
         (driver_id, amount_paise, method, reference_no, approval_id, initiated_by, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'approved')
       RETURNING id`,
      [
        a.driver_id,
        Number(a.amount_paise),
        p.method,
        p.reference_no ?? null,
        a.id,
        a.requested_by,
      ],
    );
    const payoutId = String(r.rows[0].id);
    await client.query('UPDATE settlement_approvals SET entity_id = $1 WHERE id = $2', [
      payoutId,
      a.id,
    ]);
    return { payout_id: payoutId };
  },
  admin_setting: async (client, a, reviewerId) => {
    const p = parsePayload(a.payload);
    // encodeSetting validates type/range; history + 'setting.update' audit
    // are written by setSettingTx in this same transaction.
    await setSettingTx(client, p.key, p.raw, reviewerId);
    return { key: p.key };
  },
  payment_adjustment: async (client, a, reviewerId) => {
    // Shared core: frozen-week guard (409 settlement_finalized) + the
    // commission_due bump live in ONE place (services/payments.js).
    const p = parsePayload(a.payload);
    const out = await adjustPaymentTx(client, {
      paymentId: p.payment_id,
      commissionDeltaPaise: p.commission_delta_paise,
      earningDeltaPaise: p.earning_delta_paise,
      reason: p.reason,
      adminId: reviewerId,
    });
    return { adjustment_id: String(out.row.id) };
  },
  commission_rule: async (client, a) => {
    // Payload was validated with ruleCreateSchema at stage time (frozen in
    // approval.payload) — mirrors the direct create route's INSERT.
    const p = parsePayload(a.payload);
    const r = await client.query(
      `INSERT INTO commission_rules
         (name, scope, vehicle_type, driver_id, commission_pct, priority,
          effective_from, effective_to, status, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        p.name,
        p.scope,
        p.scope === 'vehicle_type' ? VEHICLE_TO_DB[p.vehicle_type] : null,
        p.driver_id ?? null,
        p.commission_pct,
        p.priority,
        p.effective_from ? new Date(p.effective_from) : new Date(),
        p.effective_to ? new Date(p.effective_to) : null,
        p.status,
        p.notes ?? null,
        a.requested_by,
      ],
    );
    const ruleId = String(r.rows[0].id);
    await client.query('UPDATE settlement_approvals SET entity_id = $1 WHERE id = $2', [
      ruleId,
      a.id,
    ]);
    return { rule_id: Number(r.rows[0].id) };
  },
  commission_profile: async (client, a) => {
    const p = parsePayload(a.payload);
    const d = await client.query('SELECT id FROM drivers WHERE id = $1', [a.driver_id]);
    if (d.rowCount === 0) throw httpErr(404, 'driver_not_found');
    await client.query(
      `INSERT INTO driver_commission_profiles (driver_id, commission_pct, reason, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (driver_id) DO UPDATE
         SET commission_pct = EXCLUDED.commission_pct, reason = EXCLUDED.reason,
             updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [a.driver_id, p.commission_pct ?? null, p.reason ?? null, a.requested_by],
    );
    await client.query('UPDATE settlement_approvals SET entity_id = $1 WHERE id = $2', [
      a.driver_id,
      a.id,
    ]);
    return { driver_id: a.driver_id };
  },
};

// Review = guarded status transition + apply, one transaction.
// Throws: 404 not_found, 409 not_pending / self_review, 400+ from apply.
export async function reviewApproval({ id, decision, reviewNote, reviewerId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT * FROM settlement_approvals WHERE id = $1', [id]);
    if (cur.rowCount === 0) throw httpErr(404, 'not_found');
    const a = cur.rows[0];
    if (a.status !== 'pending') throw httpErr(409, 'not_pending');
    if (String(a.requested_by) === String(reviewerId)) throw httpErr(409, 'self_review');

    const nextStatus = decision === 'approve' ? 'applied' : 'rejected';
    const up = await client.query(
      `UPDATE settlement_approvals
          SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
        WHERE id = $1 AND status = 'pending'`,
      [id, nextStatus, reviewerId, reviewNote ?? null],
    );
    if (up.rowCount === 0) throw httpErr(409, 'not_pending');

    let result = {};
    if (decision === 'approve') {
      result = await APPLY[a.entity_type](client, a, reviewerId);
    }
    await client.query('COMMIT');
    const after = await getApproval(id);
    return { approval: toPublicApproval(after), result };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // original error propagates.
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function cancelApproval({ id, requesterId }) {
  const a = await getApproval(id);
  if (!a) throw httpErr(404, 'not_found');
  if (a.status !== 'pending') throw httpErr(409, 'not_pending');
  if (String(a.requested_by) !== String(requesterId)) throw httpErr(403, 'not_requester');
  const up = await query(
    `UPDATE settlement_approvals SET status = 'cancelled' WHERE id = $1 AND status = 'pending'`,
    [id],
  );
  if (up.rowCount === 0) throw httpErr(409, 'not_pending');
  const after = await getApproval(id);
  return toPublicApproval(after);
}

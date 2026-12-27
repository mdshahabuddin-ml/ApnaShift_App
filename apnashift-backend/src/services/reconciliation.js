// Super Admin Control Center — reconciliation (Phase F). A run compares
// EXPECTED money (payments ledger, gross_amount per payment in the period)
// against ACTUAL money (statement rows the admin uploads); unmatched rows
// become external lines. Per-item variance = actual - expected with the
// tolerance setting deciding matched vs unmatched. Tables (db/mssql/012)
// are MSSQL-only: reads degrade to empty/404 on CI's PG instead of 500.
import { pool, query } from '../db.js';
import { toPaise } from './money.js';
import { settingOrDefault } from './controlCenter.js';

const MISSING_TABLE = '42P01'; // pg undefined_table; mssql/db.js maps 208 -> 42P01.

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

function dateOnly(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function isoOrNull(value) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toPublicRun(r) {
  return {
    id: r.id,
    source: r.source,
    period_start: dateOnly(r.period_start),
    period_end: dateOnly(r.period_end),
    status: r.status,
    expected_paise: Number(r.expected_paise),
    actual_paise: Number(r.actual_paise),
    variance_paise: Number(r.variance_paise),
    tolerance_paise: Number(r.tolerance_paise),
    notes: r.notes ?? null,
    created_by: r.created_by ?? null,
    created_at: isoOrNull(r.created_at),
    closed_by: r.closed_by ?? null,
    closed_at: isoOrNull(r.closed_at),
    updated_at: isoOrNull(r.updated_at),
  };
}

export function toPublicItem(r) {
  return {
    id: r.id,
    reconciliation_id: r.reconciliation_id,
    payment_id: r.payment_id ?? null,
    ref_type: r.ref_type,
    ref_note: r.ref_note ?? null,
    expected_paise: Number(r.expected_paise),
    actual_paise: Number(r.actual_paise),
    variance_paise: Number(r.variance_paise),
    status: r.status,
    notes: r.notes ?? null,
    created_at: isoOrNull(r.created_at),
  };
}

// Bounds: statement periods are day-inclusive; exclusive end is computed in
// JS (no SQL date arithmetic) so both drivers get plain ISO strings.
function periodBounds(periodStart, periodEnd) {
  const start = new Date(`${periodStart}T00:00:00.000Z`).toISOString();
  const end = new Date(Date.parse(`${periodEnd}T00:00:00.000Z`) + 86400000).toISOString();
  return { start, end };
}

export async function getRun(id) {
  try {
    const r = await query('SELECT * FROM payment_reconciliation WHERE id = $1', [id]);
    return r.rowCount ? r.rows[0] : null;
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
}

export async function listRuns({ status = null, source = null, page = 1, limit = 20 }) {
  try {
    const where = [];
    const params = [];
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (source) {
      params.push(source);
      where.push(`source = $${params.length}`);
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const [rows, count] = await Promise.all([
      query(
        `SELECT * FROM payment_reconciliation${whereSql}
          ORDER BY created_at DESC, id DESC
          LIMIT ${Number(limit)} OFFSET ${Number((page - 1) * limit)}`,
        params,
      ),
      query(`SELECT COUNT(*) AS n FROM payment_reconciliation${whereSql}`, params),
    ]);
    return { items: rows.rows.map(toPublicRun), total: Number(count.rows[0].n) };
  } catch (err) {
    if (isMissingTable(err)) return { items: [], total: 0 };
    throw err;
  }
}

export async function itemCounts(runId) {
  try {
    const r = await query(
      `SELECT status, COUNT(*) AS n FROM reconciliation_items
        WHERE reconciliation_id = $1 GROUP BY status`,
      [runId],
    );
    const counts = {};
    for (const row of r.rows) counts[row.status] = Number(row.n);
    return counts;
  } catch (err) {
    if (isMissingTable(err)) return {};
    throw err;
  }
}

export async function listItems(runId, { status = null, page = 1, limit = 50 }) {
  const where = ['reconciliation_id = $1'];
  const params = [runId];
  if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const whereSql = ` WHERE ${where.join(' AND ')}`;
  const [rows, count] = await Promise.all([
    query(
      `SELECT * FROM reconciliation_items${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT ${Number(limit)} OFFSET ${Number((page - 1) * limit)}`,
      params,
    ),
    query(`SELECT COUNT(*) AS n FROM reconciliation_items${whereSql}`, params),
  ]);
  return { items: rows.rows.map(toPublicItem), total: Number(count.rows[0].n) };
}

// Create a run: one expected line per payment in the period (plus external
// lines for statement rows with no in-period payment). Rows for the same
// payment aggregate into one actual; run status is 'matched' only when every
// item is within tolerance with nothing missing or extra.
export async function createReconRun({
  source,
  periodStart,
  periodEnd,
  paymentMethod = null,
  tolerancePaise = null,
  notes = null,
  rows,
  createdBy,
}) {
  const tolerance =
    tolerancePaise ?? Number(await settingOrDefault('reconciliation.tolerance_paise', 0));
  const { start, end } = periodBounds(periodStart, periodEnd);

  const params = [start, end];
  let methodSql = '';
  if (paymentMethod) {
    params.push(paymentMethod);
    methodSql = ` AND p.payment_method = $${params.length}`;
  }
  const expectedRows = await query(
    `SELECT p.id, p.gross_amount FROM payments p
      WHERE p.created_at >= $1 AND p.created_at < $2${methodSql}
      ORDER BY p.created_at ASC`,
    params,
  );

  const expected = new Map();
  for (const r of expectedRows.rows) expected.set(r.id, toPaise(r.gross_amount));
  const expectedTotal = [...expected.values()].reduce((s, v) => s + v, 0);

  const actualByPayment = new Map();
  const externals = [];
  for (const row of rows) {
    const amount = toPaise(row.amount_rs);
    if (row.payment_id && expected.has(row.payment_id)) {
      actualByPayment.set(row.payment_id, (actualByPayment.get(row.payment_id) ?? 0) + amount);
    } else if (row.payment_id) {
      externals.push({ refNote: `payment ${row.payment_id} not in period`, amount });
    } else {
      externals.push({ refNote: row.reference, amount });
    }
  }

  const items = [];
  let actualTotal = 0;
  for (const [pid, exp] of expected) {
    const act = actualByPayment.get(pid) ?? 0;
    actualTotal += act;
    const variance = act - exp;
    let status = 'unmatched';
    if (act === 0) status = 'missing_in_actual';
    else if (Math.abs(variance) <= tolerance) status = 'matched';
    items.push({
      paymentId: pid,
      refType: 'payment',
      refNote: null,
      expected: exp,
      actual: act,
      variance,
      status,
    });
  }
  for (const x of externals) {
    actualTotal += x.amount;
    items.push({
      paymentId: null,
      refType: 'external',
      refNote: x.refNote,
      expected: 0,
      actual: x.amount,
      variance: x.amount,
      status: 'missing_in_expected',
    });
  }
  const varianceTotal = actualTotal - expectedTotal;
  const runStatus = items.some((i) => i.status !== 'matched') ? 'discrepancy' : 'matched';

  const client = await pool.connect();
  let runId;
  try {
    await client.query('BEGIN');
    const run = await client.query(
      `INSERT INTO payment_reconciliation
         (source, period_start, period_end, status, expected_paise, actual_paise,
          variance_paise, tolerance_paise, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        source,
        periodStart,
        periodEnd,
        runStatus,
        expectedTotal,
        actualTotal,
        varianceTotal,
        tolerance,
        notes ?? null,
        createdBy,
      ],
    );
    runId = run.rows[0].id;
    for (const it of items) {
      await client.query(
        `INSERT INTO reconciliation_items
           (reconciliation_id, payment_id, ref_type, ref_note, expected_paise,
            actual_paise, variance_paise, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          runId,
          it.paymentId,
          it.refType,
          it.refNote,
          it.expected,
          it.actual,
          it.variance,
          it.status,
        ],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const row = await getRun(runId);
  return { run: row, itemCount: items.length };
}

// Close: terminal freeze (closed ⇔ closed_at set, DB CHECK). 404 unknown,
// 409 already-closed.
export async function closeRun({ id, notes = null, adminId }) {
  const run = await getRun(id);
  if (!run) return { error: 'not_found' };
  if (run.status === 'closed') return { error: 'run_closed' };
  const r = await query(
    `UPDATE payment_reconciliation
        SET status = 'closed', closed_by = $2, closed_at = now(),
            notes = COALESCE($3, notes)
      WHERE id = $1 AND status <> 'closed'`,
    [id, adminId, notes],
  );
  if (r.rowCount === 0) return { error: 'run_closed' };
  return { run: await getRun(id) };
}

// Resolve one discrepancy line (notes required — the audit story).
export async function resolveItem({ runId, itemId, notes }) {
  const run = await getRun(runId);
  if (!run) return { error: 'not_found' };
  if (run.status === 'closed') return { error: 'run_closed' };
  let item;
  try {
    const r = await query(
      'SELECT * FROM reconciliation_items WHERE id = $1 AND reconciliation_id = $2',
      [itemId, runId],
    );
    if (r.rowCount === 0) return { error: 'item_not_found' };
    item = r.rows[0];
  } catch (err) {
    if (isMissingTable(err)) return { error: 'item_not_found' };
    throw err;
  }
  if (item.status === 'resolved') return { error: 'already_resolved' };
  if (item.status === 'matched') return { error: 'item_matched' };
  await query(`UPDATE reconciliation_items SET status = 'resolved', notes = $2 WHERE id = $1`, [
    itemId,
    notes,
  ]);
  const r = await query('SELECT * FROM reconciliation_items WHERE id = $1', [itemId]);
  return { item: r.rows[0] };
}

// Super Admin Control Center — read models (Phase C): settlement dashboard
// KPIs + payout calculator. Pure reads: money truth stays in payments /
// settlements / FIFO allocation (services/payments.js). The MSSQL-only
// payout tables (db/mssql/011: payout_transactions, settlement_approvals)
// are guarded — on CI's PG (never migrated) they report empty instead of
// 500, same pattern as the commission engine's safeRows. admin_settings is
// guarded too: getSetting degrades to the registry default when the table
// itself is absent.
import { query } from '../db.js';
import { paiseToRs, toPaise } from './money.js';
import { driverBalance } from './payments.js';
import { getSetting } from './settings.js';

const MISSING_TABLE = '42P01'; // pg undefined_table; mssql/db.js maps 208 -> 42P01.

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

async function safeRows(runner, sql, params = []) {
  try {
    return (await runner(sql, params)).rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

export async function settingOrDefault(key, fallback) {
  try {
    return await getSetting(key);
  } catch (err) {
    if (isMissingTable(err)) return fallback;
    throw err;
  }
}

const PAYOUT_STATUS_ORDER = [
  'initiated',
  'pending_approval',
  'approved',
  'submitted',
  'processing',
  'completed',
  'failed',
  'cancelled',
];
const PAYOUT_DONE = new Set(['completed', 'failed', 'cancelled']);

// Outstanding per driver — same derivation as GET /driver-balances (no
// pagination): commission + adjustments - FIFO-allocated, floored at 0.
// Exported for the Phase I driver-balances CSV export.
export async function perDriverOutstanding() {
  const rows = await query(
    `SELECT d.id, d.name, d.phone, d.vehicle_type,
            COALESCE(SUM(p.platform_commission), 0) AS commission,
            COALESCE(SUM(p.settled_amount), 0) AS allocated,
            COALESCE((SELECT SUM(a.commission_delta_paise)
                        FROM payment_adjustments a
                        JOIN payments p2 ON p2.id = a.payment_id
                       WHERE p2.driver_id = d.id), 0) AS adj
       FROM drivers d
       JOIN payments p ON p.driver_id = d.id
      GROUP BY d.id, d.name, d.phone, d.vehicle_type`,
  );
  return rows.rows.map((r) => {
    const outstandingPaise = Math.max(
      0,
      toPaise(r.commission) + Number(r.adj) - toPaise(r.allocated),
    );
    return {
      driver_id: r.id,
      driver_name: r.name,
      phone: r.phone,
      vehicle_type: r.vehicle_type,
      commission_rs: paiseToRs(toPaise(r.commission) + Number(r.adj)),
      settled_rs: Number(r.allocated),
      outstanding_paise: outstandingPaise,
      outstanding_rs: paiseToRs(outstandingPaise),
    };
  });
}

// GET /api/admin/control-center/dashboard — all-time collections, derived
// outstanding (headline KPI), settlement history, payout queue, pending
// approvals, and the live settlement policy settings.
export async function settlementDashboard() {
  const [pay, adj, stl, recent, drv, payouts, approvals, threshold, defMethod] =
    await Promise.all([
      query(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT driver_id) AS drivers,
                COALESCE(SUM(gross_amount), 0) AS gross,
                COALESCE(SUM(platform_commission), 0) AS commission
           FROM payments`,
      ),
      query(
        `SELECT COALESCE(SUM(commission_delta_paise), 0) AS c,
                COALESCE(SUM(earning_delta_paise), 0) AS e
           FROM payment_adjustments`,
      ),
      query(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM settlements`),
      query(
        `SELECT s.id, s.driver_id, d.name AS driver_name, s.amount, s.method,
                s.reference_no, s.notes, s.settled_at
           FROM settlements s
           LEFT JOIN drivers d ON d.id = s.driver_id
          ORDER BY s.settled_at DESC
          LIMIT 5`,
      ),
      perDriverOutstanding(),
      safeRows(
        query,
        `SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_paise), 0) AS amt
           FROM payout_transactions
          GROUP BY status`,
      ),
      safeRows(query, `SELECT COUNT(*) AS n FROM settlement_approvals WHERE status = 'pending'`),
      settingOrDefault('settlement.auto_approve_threshold_paise', 0),
      settingOrDefault('settlement.default_method', 'upi'),
    ]);

  const payRow = pay.rows[0];
  const adjRow = adj.rows[0];
  const stlRow = stl.rows[0];
  const owed = drv.filter((b) => b.outstanding_paise > 0);
  const totalOutstandingPaise = drv.reduce((s, b) => s + b.outstanding_paise, 0);
  const top = [...owed]
    .sort((a, b) => b.outstanding_paise - a.outstanding_paise)
    .slice(0, 5);

  const byStatus = PAYOUT_STATUS_ORDER.map((status) => {
    const row = payouts.find((r) => r.status === status);
    if (!row) return null;
    return { status, count: Number(row.n), amount_rs: paiseToRs(Number(row.amt)) };
  }).filter(Boolean);
  const openCount = payouts
    .filter((r) => !PAYOUT_DONE.has(r.status))
    .reduce((s, r) => s + Number(r.n), 0);
  const completedRow = payouts.find((r) => r.status === 'completed');

  return {
    generated_at: new Date().toISOString(),
    collections: {
      payments_count: Number(payRow.n),
      drivers_with_payments: Number(payRow.drivers),
      gross_rs: Number(payRow.gross),
      commission_rs: Number(payRow.commission),
      adjustments: {
        commission_paise: Number(adjRow.c),
        commission_rs: paiseToRs(Number(adjRow.c)),
        earning_paise: Number(adjRow.e),
        earning_rs: paiseToRs(Number(adjRow.e)),
      },
    },
    outstanding: {
      total_rs: paiseToRs(totalOutstandingPaise),
      drivers_owed: owed.length,
      drivers_clear: drv.length - owed.length,
      top,
    },
    settlements: {
      count: Number(stlRow.n),
      total_rs: Number(stlRow.total),
      recent: recent.rows.map((s) => ({
        id: s.id,
        driver_id: s.driver_id,
        driver_name: s.driver_name,
        amount_rs: Number(s.amount),
        method: s.method,
        reference_no: s.reference_no,
        notes: s.notes,
        settled_at: s.settled_at,
      })),
    },
    payouts: {
      by_status: byStatus,
      open_count: openCount,
      completed_rs: paiseToRs(Number(completedRow?.amt ?? 0)),
    },
    approvals: {
      pending: Number(approvals[0]?.n ?? 0),
    },
    settings: {
      auto_approve_threshold_paise: Number(threshold),
      default_method: defMethod,
    },
  };
}

// Payout calculator (read-only): what would be paid (given or suggested),
// whether the amount clears the outstanding balance, and whether the
// auto-approve threshold would require maker-checker approval (Phase D
// wires the real request + approval endpoints on top of this policy).
export async function payoutCalculate(driver, { amountRs, method, referenceNo } = {}) {
  const balance = await driverBalance(query, driver.id);
  const threshold = Number(
    await settingOrDefault('settlement.auto_approve_threshold_paise', 0),
  );
  const defaultMethod = await settingOrDefault('settlement.default_method', 'upi');

  const amountPaise = amountRs == null ? null : toPaise(amountRs);
  // With no explicit amount, the calculator evaluates the suggested payout.
  const evalPaise = amountPaise ?? balance.outstanding_paise;
  const requiresApproval = !(threshold > 0 && evalPaise <= threshold);
  let reason = 'under_threshold';
  if (threshold <= 0) reason = 'threshold_zero';
  else if (evalPaise > threshold) reason = 'above_threshold';

  const validation =
    amountPaise == null
      ? { amount_provided: false, within_outstanding: null, exceeds_by_rs: null }
      : {
          amount_provided: true,
          within_outstanding: amountPaise <= balance.outstanding_paise,
          exceeds_by_rs:
            amountPaise > balance.outstanding_paise
              ? paiseToRs(amountPaise - balance.outstanding_paise)
              : 0,
        };

  return {
    driver: {
      id: driver.id,
      name: driver.name,
      phone: driver.phone,
      vehicle_type: driver.vehicle_type,
    },
    balance,
    calculator: {
      amount_rs: paiseToRs(evalPaise),
      amount_paise: evalPaise,
      method: method ?? defaultMethod,
      reference_no: referenceNo ?? null,
      suggested_amount_rs: balance.outstanding_rs,
      suggested_amount_paise: balance.outstanding_paise,
      validation,
      approval: {
        auto_approve_threshold_paise: threshold,
        requires_approval: requiresApproval,
        reason,
      },
    },
  };
}

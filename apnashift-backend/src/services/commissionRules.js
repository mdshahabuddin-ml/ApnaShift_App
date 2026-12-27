// Commission rules engine (Super Admin Control Center). One resolver, every
// caller shares it. Resolution order:
//   1. driver_commission_profiles override — gated by the admin_settings key
//      commission.allow_driver_override (registry default true)
//   2. booking commission_percent snapshot (creation-time rate lock)
//   3. commission_rules — active + windowed right now, specificity driver >
//      vehicle_type > platform, then priority DESC, effective_from DESC, id DESC
//   4. legacy pricing_rules.commission_percent > platform_settings 'commission'
// The engine only affects FUTURE bookings; existing payments keep their
// locked commission_pct (a driver profile override is the one deliberate
// exception — it is an explicit admin edit on that driver).
// CI safety: admin_settings / commission_rules / driver_commission_profiles
// exist only via db/mssql/009-013 — CI's PG never runs them, so every read
// is guarded: a missing table behaves like "nothing configured" and the
// legacy chain runs unchanged (booking/delivery/estimate paths never 500).
import { query } from '../db.js';
import { SETTING_DEFS } from './settings.js';
import { VEHICLE_TO_API } from '../validation/auth.js';

// pg undefined_table; the mssql driver maps error 208 onto the same code.
const MISSING_TABLE = '42P01';

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

// Missing table -> [] (engine off) instead of a 500 on CI's PG.
async function safeRows(runner, sql, params = []) {
  try {
    const r = await runner(sql, params);
    return r.rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

function overrideDefault() {
  return SETTING_DEFS['commission.allow_driver_override'].default === true;
}

// Read the override switch with the CALLER's runner (tx-safe — delivery
// resolves inside its own transaction). Registry default on a missing row,
// and on a missing table (CI's PG).
export async function driverOverrideAllowed(runner = query) {
  try {
    const r = await runner(
      `SELECT value FROM admin_settings WHERE key = 'commission.allow_driver_override'`,
    );
    if (r.rowCount === 0) return overrideDefault();
    const raw = r.rows[0].value;
    let val;
    try {
      val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      val = null;
    }
    return val === true;
  } catch (err) {
    if (isMissingTable(err)) return overrideDefault();
    throw err;
  }
}

export const RULE_COLS = `id, name, scope, vehicle_type, driver_id, commission_pct,
  priority, effective_from, effective_to, status, notes, created_by, created_at, updated_at`;

function isoOrNull(v) {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Public rule shape (API snake_case vehicle; DECIMAL -> Number; ISO dates).
export function toPublicRule(row) {
  return {
    id: Number(row.id),
    name: row.name,
    scope: row.scope,
    vehicle_type: row.vehicle_type ? (VEHICLE_TO_API[row.vehicle_type] ?? row.vehicle_type) : null,
    driver_id: row.driver_id ?? null,
    commission_pct: Number(row.commission_pct),
    priority: Number(row.priority),
    effective_from: isoOrNull(row.effective_from),
    effective_to: isoOrNull(row.effective_to),
    status: row.status,
    notes: row.notes ?? null,
    created_by: row.created_by ?? null,
    created_at: isoOrNull(row.created_at),
    updated_at: isoOrNull(row.updated_at),
  };
}

// driver_id compare case-insensitively (mssql lowercases uniqueidentifier
// results; JWT ids come from DB rows, but never trust case to decide).
function sameId(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined &&
    String(a).toLowerCase() === String(b).toLowerCase();
}

const SCOPE_RANK = { driver: 3, vehicle_type: 2, platform: 1 };

function matchesScope(rule, { driverId = null, vehicleTypeDb = null }) {
  if (rule.scope === 'platform') return true;
  if (rule.scope === 'vehicle_type') {
    return vehicleTypeDb !== null && rule.vehicle_type === vehicleTypeDb;
  }
  return sameId(rule.driver_id, driverId);
}

function inWindow(rule, at) {
  const from = new Date(rule.effective_from);
  if (Number.isNaN(from.getTime()) || from > at) return false;
  if (rule.effective_to !== null && rule.effective_to !== undefined) {
    const to = new Date(rule.effective_to);
    if (Number.isNaN(to.getTime()) || to <= at) return false;
  }
  return true;
}

// PURE winner pick — shared by the live resolver and the preview endpoint.
// Specificity first (driver > vehicle_type > platform), then priority,
// then the newest window, then the newest row. status/window live here (not
// only in SQL) so preview can feed candidate rows through the same path.
export function pickRule(rows, ctx) {
  const at = ctx.at ?? new Date();
  const eligible = rows.filter(
    (r) => r.status === 'active' && inWindow(r, at) && matchesScope(r, ctx),
  );
  if (eligible.length === 0) return null;
  eligible.sort(
    (a, b) =>
      SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope] ||
      Number(b.priority) - Number(a.priority) ||
      new Date(b.effective_from) - new Date(a.effective_from) ||
      Number(b.id) - Number(a.id),
  );
  return eligible[0];
}

// Rules whose window covers `at` (SQL prefilter; pickRule re-checks anyway).
export async function activeRulesAt(at = new Date(), runner = query) {
  return safeRows(
    runner,
    `SELECT ${RULE_COLS} FROM commission_rules
      WHERE status = 'active' AND effective_from <= $1
        AND (effective_to IS NULL OR effective_to > $1)`,
    [at],
  );
}

// Per-driver override pct, or null (no row / NULL pct = fall through).
export async function driverOverridePct(driverId, runner = query) {
  const rows = await safeRows(
    runner,
    'SELECT commission_pct FROM driver_commission_profiles WHERE driver_id = $1',
    [driverId],
  );
  if (rows.length === 0 || rows[0].commission_pct === null || rows[0].commission_pct === undefined) {
    return null;
  }
  return Number(rows[0].commission_pct);
}

// GET list for the control center (guarded: missing table -> empty page).
export async function listRules(filters, runner = query) {
  const where = [];
  const params = [];
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters.scope) {
    params.push(filters.scope);
    where.push(`scope = $${params.length}`);
  }
  if (filters.vehicleTypeDb) {
    params.push(filters.vehicleTypeDb);
    where.push(`vehicle_type = $${params.length}`);
  }
  if (filters.driverId) {
    params.push(filters.driverId);
    where.push(`driver_id = $${params.length}`);
  }
  const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  const rows = await safeRows(
    runner,
    `SELECT ${RULE_COLS} FROM commission_rules${whereSql}
      ORDER BY priority DESC, effective_from DESC, id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, filters.limit, (filters.page - 1) * filters.limit],
  );
  const countRows = await safeRows(
    runner,
    `SELECT COUNT(*) AS n FROM commission_rules${whereSql}`,
    params,
  );
  return {
    items: rows.map(toPublicRule),
    total: countRows.length > 0 ? Number(countRows[0].n) : 0,
  };
}

export async function getRule(id, runner = query) {
  const rows = await safeRows(
    runner,
    `SELECT ${RULE_COLS} FROM commission_rules WHERE id = $1`,
    [id],
  );
  return rows.length > 0 ? rows[0] : null;
}

// Legacy fallback inlined from payments.js (getVehicleCommissionPct +
// getCommissionPct) — this module must not import payments.js because
// payments.js delegates its resolver HERE (a cycle neither side wants).
async function legacyPct(vehicleTypeDb, runner) {
  if (vehicleTypeDb) {
    const pr = await runner(
      'SELECT commission_percent FROM pricing_rules WHERE vehicle_type = $1',
      [vehicleTypeDb],
    );
    if (
      pr.rowCount > 0 &&
      pr.rows[0].commission_percent !== null &&
      pr.rows[0].commission_percent !== undefined
    ) {
      return { commission_pct: Number(pr.rows[0].commission_percent), source: 'pricing_rules' };
    }
  }
  const ps = await runner(`SELECT value FROM platform_settings WHERE key = 'commission'`);
  const pct = ps.rowCount > 0 && ps.rows[0].value?.pct !== undefined
    ? Number(ps.rows[0].value.pct)
    : NaN;
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    const err = new Error('commission_not_configured');
    err.status = 500;
    throw err;
  }
  return { commission_pct: pct, source: 'platform' };
}

// The chain itself. `snapshot` is the booking's creation-time pct (null at
// booking creation — there is no snapshot yet). Returns every stage so the
// control-center preview can show WHY a rate won.
export async function resolveCommission(
  { driverId = null, vehicleTypeDb = null, snapshot = null, at = null },
  runner = query,
) {
  const now = at ?? new Date();
  const chain = [];
  // 1. Per-driver profile override (explicit admin switch, default on).
  if (driverId) {
    if (await driverOverrideAllowed(runner)) {
      const overridePct = await driverOverridePct(driverId, runner);
      if (overridePct !== null) {
        chain.push({ stage: 'driver_profile', matched: true, commission_pct: overridePct });
        return { commission_pct: overridePct, source: 'driver_profile', rule: null, chain };
      }
      chain.push({ stage: 'driver_profile', matched: false });
    } else {
      chain.push({ stage: 'driver_profile', matched: false, note: 'override_disabled' });
    }
  }
  // 2. Booking snapshot — the creation-time rate lock.
  if (snapshot !== null && snapshot !== undefined) {
    const pct = Number(snapshot);
    chain.push({ stage: 'snapshot', matched: true, commission_pct: pct });
    return { commission_pct: pct, source: 'snapshot', rule: null, chain };
  }
  chain.push({ stage: 'snapshot', matched: false, note: 'no_snapshot' });
  // 3. Rules engine (specificity + priority winner).
  const rules = await activeRulesAt(now, runner);
  const rule = pickRule(rules, { driverId, vehicleTypeDb, at: now });
  if (rule) {
    const pct = Number(rule.commission_pct);
    chain.push({ stage: 'rule', matched: true, rule_id: Number(rule.id), commission_pct: pct });
    return { commission_pct: pct, source: 'rule', rule: toPublicRule(rule), chain };
  }
  chain.push({ stage: 'rule', matched: false });
  // 4. Legacy: per-vehicle pricing_rules > platform commission setting.
  const legacy = await legacyPct(vehicleTypeDb, runner);
  chain.push({
    stage: 'legacy',
    matched: true,
    source: legacy.source,
    commission_pct: legacy.commission_pct,
  });
  return { ...legacy, rule: null, chain };
}

// ------------------------------------------------------------ profile reads

const PROFILE_COLS = `p.driver_id, p.commission_pct, p.reason, p.updated_by,
  p.created_at, p.updated_at, d.name AS driver_name, d.phone AS driver_phone`;

export function toPublicProfile(row) {
  return {
    driver_id: row.driver_id,
    driver_name: row.driver_name ?? null,
    driver_phone: row.driver_phone ?? null,
    commission_pct:
      row.commission_pct === null || row.commission_pct === undefined
        ? null
        : Number(row.commission_pct),
    reason: row.reason ?? null,
    updated_by: row.updated_by ?? null,
    created_at: isoOrNull(row.created_at),
    updated_at: isoOrNull(row.updated_at),
  };
}

export async function getProfile(driverId, runner = query) {
  const rows = await safeRows(
    runner,
    `SELECT ${PROFILE_COLS} FROM driver_commission_profiles p
       JOIN drivers d ON d.id = p.driver_id
      WHERE p.driver_id = $1`,
    [driverId],
  );
  return rows.length > 0 ? rows[0] : null;
}

export async function listProfiles({ page, limit }, runner = query) {
  const rows = await safeRows(
    runner,
    `SELECT ${PROFILE_COLS} FROM driver_commission_profiles p
       JOIN drivers d ON d.id = p.driver_id
      ORDER BY p.updated_at DESC
      LIMIT $1 OFFSET $2`,
    [limit, (page - 1) * limit],
  );
  const countRows = await safeRows(
    runner,
    'SELECT COUNT(*) AS n FROM driver_commission_profiles',
    [],
  );
  return { rows, total: countRows.length > 0 ? Number(countRows[0].n) : 0 };
}

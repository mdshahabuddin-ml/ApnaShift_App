// Admin settings center (Super Admin Control Center) â€” typed key/value over
// admin_settings + append-only admin_settings_history.
// Values are stored as JSON text so number/boolean/string round-trip exactly.
// Registry-first design: every key the app understands is declared in
// SETTING_DEFS below (type/category/default/validation). Writes to unknown
// keys are rejected (400 unknown_setting) so a typo can never create a dead
// row. Reads merge registry defaults with DB overrides â€” a missing row means
// "use the default", never an error.
// Money settings are integer PAISE (services/money.js convention) â€” never Rs.
import { query, pool } from '../db.js';
import { logAuditTx } from './audit.js';

// CI's PG never runs db/mssql/009 — registry-only reads degrade instead of
// 500 (same pattern as services/controlCenter.js safeRows).
const MISSING_TABLE = '42P01'; // pg undefined_table; mssql/db.js maps 208 -> 42P01.

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

// key -> definition. `type` must match the admin_settings.value_type CHECK.
// `enum` narrows string values; `min`/`max` bound numbers.
export const SETTING_DEFS = {
  'settlement.auto_approve_threshold_paise': {
    type: 'number',
    category: 'settlement',
    default: 0,
    min: 0,
    max: 100000000, // Rs 10,00,000 ceiling
    description:
      'Payouts at/under this many paise settle without a second approval (0 = every payout needs approval).',
  },
  'settlement.default_method': {
    type: 'string',
    category: 'settlement',
    default: 'upi',
    enum: ['upi', 'bank_transfer', 'cash'],
    description: 'Default payout method for new payout transactions.',
  },
  'commission.allow_driver_override': {
    type: 'boolean',
    category: 'commission',
    default: true,
    description: 'When true, driver-level commission profiles beat vehicle/platform rules.',
  },
  'reconciliation.tolerance_paise': {
    type: 'number',
    category: 'reconciliation',
    default: 0,
    min: 0,
    max: 10000000,
    description: 'Absolute per-item variance (paise) still reported as matched.',
  },
  'adjustment.require_approval_above_paise': {
    type: 'number',
    category: 'finance',
    default: 0,
    min: 0,
    max: 100000000,
    description: 'Payment adjustments whose absolute delta exceeds this need approval (0 = never).',
  },
  // ---- Pricing engine v3 (customer quote). Defaults reproduce the legacy
  // engine exactly: extras 0, tax 0%, bulky Rs 100, Rs 20/item over 5.
  'pricing.bulky_charge_paise': {
    type: 'number', category: 'pricing', default: 10000, min: 0, max: 10000000,
    description: 'Load adjustment: flat surcharge when the customer has a bulky item (paise).',
  },
  'pricing.extra_item_charge_paise': {
    type: 'number', category: 'pricing', default: 2000, min: 0, max: 1000000,
    description: 'Load adjustment: charge per item beyond the free item count (paise).',
  },
  'pricing.free_item_count': {
    type: 'number', category: 'pricing', default: 5, min: 0, max: 100,
    description: 'Items included in the fare before the per-item charge applies.',
  },
  'pricing.max_helpers': {
    type: 'number', category: 'pricing', default: 4, min: 0, max: 10,
    description: 'Maximum helpers a customer can request on one booking.',
  },
  'pricing.toll_flat_paise': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 10000000,
    description: 'Toll charge added when the customer marks the route as tolled (paise; 0 = off).',
  },
  'pricing.parking_charge_paise': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 10000000,
    description: 'Parking charge when paid parking is needed at pickup/drop (paise; 0 = off).',
  },
  'pricing.stairs_per_floor_paise': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 1000000,
    description: 'Per-floor charge for pickup/drop floors without a lift (paise; 0 = off).',
  },
  'pricing.free_waiting_minutes': {
    type: 'number', category: 'pricing', default: 15, min: 0, max: 600,
    description: 'Waiting minutes included free before the per-minute waiting charge.',
  },
  'pricing.waiting_per_minute_paise': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 100000,
    description: 'Extra waiting charge per minute beyond the free minutes (paise; 0 = off).',
  },
  'pricing.special_handling_paise': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 10000000,
    description: 'Special handling (fragile/valuable goods) flat charge (paise; 0 = off).',
  },
  'pricing.tax_percent': {
    type: 'number', category: 'pricing', default: 0, min: 0, max: 50,
    description: 'Tax (e.g. GST) percent applied on the subtotal (0 = no tax line).',
  },
  'notifications.settlement_reminder_enabled': {
    type: 'boolean',
    category: 'notifications',
    default: false,
    description: 'Master switch for settlement due reminders (templates in notification_templates).',
  },
};

export const SETTING_KEYS = Object.keys(SETTING_DEFS);

function err400(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// Registry-default value for one key (already typed).
function registryDefault(key) {
  return SETTING_DEFS[key].default;
}

// Validate + normalize a raw value against a key's definition.
// Returns the JSON text stored in the DB.
export function encodeSetting(key, raw) {
  const def = SETTING_DEFS[key];
  if (!def) throw err400('unknown_setting');
  if (raw === undefined || raw === null) throw err400('value_required');

  if (def.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw err400('value_must_be_number');
    if (def.min !== undefined && n < def.min) throw err400('value_below_min');
    if (def.max !== undefined && n > def.max) throw err400('value_above_max');
    return JSON.stringify(n);
  }
  if (def.type === 'boolean') {
    if (typeof raw !== 'boolean') throw err400('value_must_be_boolean');
    return JSON.stringify(raw);
  }
  if (def.type === 'string') {
    if (typeof raw !== 'string') throw err400('value_must_be_string');
    const v = raw.trim();
    if (v.length === 0 || v.length > 200) throw err400('value_length');
    if (def.enum && !def.enum.includes(v)) throw err400('value_not_allowed');
    return JSON.stringify(v);
  }
  // json â€” anything JSON-serializable.
  try {
    return JSON.stringify(raw);
  } catch {
    throw err400('value_not_serializable');
  }
}

// DB JSON text -> typed JS value.
function decodeSetting(row) {
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value; // legacy/plain text row â€” return as-is
  }
}

// Public shape for one setting (API responses + UI forms).
function publicSetting(key, row) {
  const def = SETTING_DEFS[key];
  const overridden = !!row;
  return {
    key,
    value: row ? decodeSetting(row) : registryDefault(key),
    type: def.type,
    category: def.category,
    description: def.description,
    ...(def.enum ? { options: def.enum } : {}),
    ...(def.min !== undefined ? { min: def.min } : {}),
    ...(def.max !== undefined ? { max: def.max } : {}),
    overridden,
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

// GET data: all registered settings, DB overrides merged in.
// category filter is registry-side so unknown categories return [] not 400.
export async function listSettings(category) {
  let rows = [];
  try {
    const r = await query(
      `SELECT key, value, updated_by, updated_at FROM admin_settings`,
      [],
    );
    rows = r.rows;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    // Table absent -> registry defaults, overridden:false for every key.
  }
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const keys = SETTING_KEYS.filter((k) => !category || SETTING_DEFS[k].category === category);
  return keys.map((k) => publicSetting(k, byKey.get(k)));
}

// Single typed value (registry default when no row). Used by services/routes.
export async function getSetting(key) {
  if (!SETTING_DEFS[key]) throw err400('unknown_setting');
  const r = await query(`SELECT key, value, updated_by, updated_at FROM admin_settings WHERE key = $1`, [key]);
  return r.rowCount > 0 ? decodeSetting(r.rows[0]) : registryDefault(key);
}

// Bulk read for code that needs several keys without N queries.
export async function getSettings(keys) {
  const out = {};
  for (const k of keys) out[k] = await getSetting(k);
  return out;
}

// PUT one setting: validate -> upsert + history + audit in ONE transaction.
// Returns the public shape after commit. `client` must already be BEGIN'd
// by the caller (route owns BEGIN/COMMIT/ROLLBACK).
export async function setSettingTx(client, key, raw, adminId) {
  const encoded = encodeSetting(key, raw);
  const prev = await client.query(`SELECT key, value FROM admin_settings WHERE key = $1`, [key]);
  const oldText = prev.rowCount > 0 ? prev.rows[0].value : null;

  await client.query(
    `INSERT INTO admin_settings (key, value, value_type, category, description, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [
      key,
      encoded,
      SETTING_DEFS[key].type,
      SETTING_DEFS[key].category,
      SETTING_DEFS[key].description,
      adminId,
    ],
  );
  await client.query(
    `INSERT INTO admin_settings_history (setting_key, old_value, new_value, changed_by)
     VALUES ($1, $2, $3, $4)`,
    [key, oldText, encoded, adminId],
  );
  await logAuditTx(client, adminId, 'setting.update', 'admin_setting', key, {
    old: oldText,
    new: encoded,
  });

  const after = await client.query(
    `SELECT key, value, updated_by, updated_at FROM admin_settings WHERE key = $1`,
    [key],
  );
  return publicSetting(key, after.rows[0]);
}

// Non-tx convenience (own transaction) â€” for scripts/tests.
export async function setSetting(key, raw, adminId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await setSettingTx(client, key, raw, adminId);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // original error propagates
    }
    throw err;
  } finally {
    client.release();
  }
}

// Change history for one key (control-center audit view).
export async function settingHistory(key, limit = 20) {
  if (!SETTING_DEFS[key]) throw err400('unknown_setting');
  const n = Math.min(100, Math.max(1, limit));
  let rows;
  try {
    const r = await query(
      `SELECT setting_key, old_value, new_value, changed_by, created_at
         FROM admin_settings_history WHERE setting_key = $1
       ORDER BY id DESC LIMIT $2`,
      [key, n],
    );
    rows = r.rows;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return [];
  }
  return rows.map((h) => ({
    key: h.setting_key,
    old_value: h.old_value === null ? null : safeJson(h.old_value),
    new_value: safeJson(h.new_value),
    changed_by: h.changed_by,
    created_at: h.created_at,
  }));
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

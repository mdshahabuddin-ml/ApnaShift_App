// Notification templates (Phase K): the editable copy for push/SMS/WhatsApp/
// email messages (db/mssql/013; UNIQUE (key, locale); seeded rows live in the
// migration itself). {{placeholder}} rendering is pure — vars not present in
// the input keep their token so a typo stays visible instead of vanishing.
// The table is MSSQL-only: reads degrade to []/null when it is absent (CI's
// PG never runs 013), same guard pattern as services/controlCenter.js.
// Writes are NOT guarded — an upsert against a missing table surfaces the
// normal 500, exactly like settings PUT.
import { query } from '../db.js';

const MISSING_TABLE = '42P01'; // pg undefined_table; mssql/db.js maps 208 -> 42P01.

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

function isoOrNull(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

// Replace {{name}} tokens; unknown names are left untouched (visible).
export function renderTemplate(text, vars = {}) {
  if (text == null) return null;
  return String(text).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (token, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : token,
  );
}

export function toPublicTemplate(row) {
  return {
    id: Number(row.id),
    key: row.key,
    channel: row.channel,
    title: row.title ?? null,
    body: row.body,
    locale: row.locale,
    is_active: !!row.is_active,
    updated_by: row.updated_by ?? null,
    created_at: isoOrNull(row.created_at),
    updated_at: isoOrNull(row.updated_at),
  };
}

// List with optional filters (key exact-match, channel, locale, active).
export async function listTemplates({ key, channel, locale, active } = {}) {
  const conds = [];
  const params = [];
  if (key) {
    params.push(key);
    conds.push(`key = $${params.length}`);
  }
  if (channel) {
    params.push(channel);
    conds.push(`channel = $${params.length}`);
  }
  if (locale) {
    params.push(locale);
    conds.push(`locale = $${params.length}`);
  }
  if (active !== undefined) {
    params.push(active);
    conds.push(`is_active = $${params.length}`);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  let rows = [];
  try {
    // No ORDER BY key here: translate's bare-`key` rewrite only covers
    // WHERE/AND/OR/SET/SELECT/INTO/(/, positions, and `key` is reserved in
    // T-SQL — sort engine-agnostically in JS instead (a handful of rows).
    const r = await query(
      `SELECT * FROM notification_templates ${where}`,
      params,
    );
    rows = r.rows;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    // Table absent (CI PG) -> empty list, same as every other guarded read.
  }
  return rows
    .map(toPublicTemplate)
    .sort(
      (a, b) =>
        a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale),
    );
}

// One template by (key, locale); null when missing or the table is absent.
export async function getTemplate(key, locale) {
  try {
    const r = await query(
      'SELECT * FROM notification_templates WHERE key = $1 AND locale = $2',
      [key, locale],
    );
    return r.rowCount > 0 ? toPublicTemplate(r.rows[0]) : null;
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
}

// Insert-or-update on the (key, locale) unique index; returns the public
// shape after commit. Single statement — no explicit transaction needed.
export async function upsertTemplate({ key, channel, title, body, locale, isActive }, adminId) {
  const r = await query(
    `INSERT INTO notification_templates (key, channel, title, body, locale, is_active, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (key, locale) DO UPDATE
       SET channel = EXCLUDED.channel,
           title = EXCLUDED.title,
           body = EXCLUDED.body,
           is_active = EXCLUDED.is_active,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING *`,
    [key, channel, title ?? null, body, locale, isActive, adminId],
  );
  return toPublicTemplate(r.rows[0]);
}

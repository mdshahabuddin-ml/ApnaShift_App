// RBAC (Phase H): granular permissions on top of the admins.role tier.
// Catalog is registry-side (mirrors db/mssql/013's seeded permission keys);
// role rows live in admin_roles + admin_permissions + admin_role_members.
// Enforcement is OPT-IN: a super_admin bypasses; a tier admin with NO role
// memberships keeps full legacy access (existing behaviour unchanged); the
// moment roles are granted, only the union of their permissions passes.
// Tables are MSSQL-only — non-prod reads degrade (empty / allow-all) on
// CI's PG; PRODUCTION fails CLOSED (deny — review H1; server.js also
// asserts the tables exist at boot).
import { query, pool } from '../db.js';
import { config } from '../config.js';

const MISSING_TABLE = '42P01'; // pg undefined_table; mssql/db.js maps 208 -> 42P01.
let missingTablesWarned = false;

function isMissingTable(err) {
  return err?.code === MISSING_TABLE || Number(err?.code) === 208;
}

// Canonical permission keys (as seeded by db/mssql/013).
export const PERMISSIONS = [
  'adjustment.create',
  'ledger.read',
  'payout.initiate',
  'reconciliation.manage',
  'reports.read',
  'settings.read',
  'settlement.dispute',
  'settlement.view',
];
const PERMISSION_SET = new Set(PERMISSIONS);

export function isKnownPermission(perm) {
  return PERMISSION_SET.has(perm);
}

function isoOrNull(value) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Opt-in gate: no memberships -> legacy tier behaviour (allow). With any
// membership -> require the permission across the admin's roles. Missing
// tables (CI) -> allow, same legacy path.
export async function adminHasPermission(adminId, permission) {
  try {
    const r = await query(
      `SELECT
         (SELECT COUNT(*) FROM admin_role_members WHERE admin_id = $1) AS roles,
         (SELECT COUNT(*) FROM admin_role_members m
            JOIN admin_permissions p ON p.role_id = m.role_id
           WHERE m.admin_id = $1 AND p.permission = $2) AS grants`,
      [adminId, permission],
    );
    const row = r.rows[0];
    if (Number(row.roles) === 0) return true;
    return Number(row.grants) > 0;
  } catch (err) {
    if (isMissingTable(err)) {
      // Missing RBAC tables must never silently become allow-all in prod.
      if (config.env === 'production') {
        console.error('[rbac] admin_role tables missing — DENY (fail-closed). db/mssql/013 chalao.');
        return false;
      }
      if (!missingTablesWarned) {
        missingTablesWarned = true;
        console.warn('[rbac] admin_role tables missing — legacy allow-all fallback (non-prod only).');
      }
      return true;
    }
    throw err;
  }
}

export function toPublicRole(role, permissions = [], memberIds = []) {
  return {
    id: Number(role.id),
    name: role.name,
    description: role.description ?? null,
    is_system: !!role.is_system,
    created_by: role.created_by ?? null,
    permissions: [...permissions].sort(),
    member_ids: memberIds,
    created_at: isoOrNull(role.created_at),
    updated_at: isoOrNull(role.updated_at),
  };
}

export async function listRoles() {
  try {
    const [roles, perms, members] = await Promise.all([
      query('SELECT * FROM admin_roles ORDER BY name'),
      query('SELECT role_id, permission FROM admin_permissions'),
      query('SELECT admin_id, role_id FROM admin_role_members'),
    ]);
    const permsByRole = new Map();
    for (const p of perms.rows) {
      if (!permsByRole.has(p.role_id)) permsByRole.set(p.role_id, []);
      permsByRole.get(p.role_id).push(p.permission);
    }
    const membersByRole = new Map();
    for (const m of members.rows) {
      if (!membersByRole.has(m.role_id)) membersByRole.set(m.role_id, []);
      membersByRole.get(m.role_id).push(m.admin_id);
    }
    return roles.rows.map((r) =>
      toPublicRole(r, permsByRole.get(Number(r.id)) ?? [], membersByRole.get(Number(r.id)) ?? []),
    );
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

export async function getRole(id) {
  let role;
  try {
    const r = await query('SELECT * FROM admin_roles WHERE id = $1', [id]);
    if (r.rowCount === 0) return null;
    role = r.rows[0];
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
  const [perms, members] = await Promise.all([
    query('SELECT permission FROM admin_permissions WHERE role_id = $1 ORDER BY permission', [id]),
    query('SELECT admin_id FROM admin_role_members WHERE role_id = $1 ORDER BY created_at', [id]),
  ]);
  return toPublicRole(
    role,
    perms.rows.map((p) => p.permission),
    members.rows.map((m) => m.admin_id),
  );
}

async function insertPermissionsTx(client, roleId, permissions) {
  for (const perm of permissions) {
    await client.query(
      'INSERT INTO admin_permissions (role_id, permission) VALUES ($1, $2)',
      [roleId, perm],
    );
  }
}

async function logRoleTx(client, action, role, before, after, actorId) {
  await client.query(
    `INSERT INTO admin_audit_logs (admin_id, action, entity, entity_id, before_json, after_json)
     VALUES ($1, $2, 'admin_role', $3, $4, $5)`,
    [
      actorId ?? null,
      action,
      String(role.id ?? role.name),
      before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after),
    ],
  );
}

export async function createRole({ name, description = null, permissions = [], createdBy = null }) {
  const dup = await query('SELECT id FROM admin_roles WHERE name = $1', [name]);
  if (dup.rowCount > 0) return { error: 'role_exists', role_id: Number(dup.rows[0].id) };

  const client = await pool.connect();
  let roleId;
  let created;
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO admin_roles (name, description, is_system, created_by)
       VALUES ($1, $2, FALSE, $3)
       RETURNING *`,
      [name, description, createdBy],
    );
    created = r.rows[0];
    roleId = Number(created.id);
    await insertPermissionsTx(client, roleId, permissions);
    await logRoleTx(client, 'role.create', created, null, { name, description, permissions }, createdBy);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { role: await getRole(roleId) };
}

export async function updateRole({ id, description, permissions, actorId = null }) {
  const before = await getRole(id);
  if (!before) return { error: 'not_found' };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (description !== undefined) {
      await client.query('UPDATE admin_roles SET description = $2, updated_at = now() WHERE id = $1', [
        id,
        description,
      ]);
    } else {
      await client.query('UPDATE admin_roles SET updated_at = now() WHERE id = $1', [id]);
    }
    if (permissions !== undefined) {
      await client.query('DELETE FROM admin_permissions WHERE role_id = $1', [id]);
      await insertPermissionsTx(client, id, permissions);
    }
    await logRoleTx(
      client,
      'role.update',
      { id },
      before,
      {
        description: description !== undefined ? description : before.description,
        permissions: permissions !== undefined ? permissions : before.permissions,
      },
      actorId,
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { role: await getRole(id) };
}

export async function deleteRole(id, actorId = null) {
  const before = await getRole(id);
  if (!before) return { error: 'not_found' };
  if (before.is_system) return { error: 'system_role' };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM admin_roles WHERE id = $1', [id]);
    await logRoleTx(client, 'role.delete', { id }, before, null, actorId);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { role: before };
}

export async function grantMember({ roleId, adminId, grantedBy = null }) {
  const role = await getRole(roleId);
  if (!role) return { error: 'role_not_found' };
  const admin = await query('SELECT id FROM admins WHERE id = $1', [adminId]);
  if (admin.rowCount === 0) return { error: 'admin_not_found' };
  const dup = await query(
    'SELECT admin_id FROM admin_role_members WHERE admin_id = $1 AND role_id = $2',
    [adminId, roleId],
  );
  if (dup.rowCount > 0) return { error: 'already_member', role };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO admin_role_members (admin_id, role_id, granted_by)
       VALUES ($1, $2, $3)`,
      [adminId, roleId, grantedBy],
    );
    await logRoleTx(client, 'role.grant', { id: roleId }, null, { admin_id: adminId, role: role.name }, grantedBy);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { role: await getRole(roleId) };
}

export async function revokeMember({ roleId, adminId, actorId = null }) {
  const role = await getRole(roleId);
  if (!role) return { error: 'role_not_found' };

  const client = await pool.connect();
  let deleted;
  try {
    await client.query('BEGIN');
    const r = await client.query(
      'DELETE FROM admin_role_members WHERE admin_id = $1 AND role_id = $2',
      [adminId, roleId],
    );
    if (r.rowCount === 0) {
      await client.query('ROLLBACK');
      return { error: 'not_member' };
    }
    deleted = r.rowCount;
    await logRoleTx(client, 'role.revoke', { id: roleId }, { admin_id: adminId }, null, actorId);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { role: await getRole(roleId), deleted };
}

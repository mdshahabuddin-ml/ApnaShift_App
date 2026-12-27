// RBAC (Phase H): role/permission catalog + role lifecycle + membership,
// and opt-in requirePermission enforcement (no memberships = legacy tier
// behaviour; grant a role = only its permissions pass). Management-endpoint
// RBAC and catalog checks run everywhere; lifecycle/enforcement tests skip
// when the MSSQL-only RBAC tables are absent (CI's PG, db/mssql/013).
// Run: npx vitest run tests/rbac.test.js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';
import {
  applyTestSchema,
  truncateAll,
  makeTestClient,
  hasTestDb,
  tableExists,
} from './helpers/db.js';
import { PERMISSIONS } from '../src/services/permissions.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let rbacReady = false;
let phoneSeq = 9898000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

let superUser;
let adminUser;
let userTok;
let userPhone;
let driverId;

const UUID0 = '00000000-0000-0000-0000-000000000000';
const UUID_NX = '22222222-2222-2222-2222-222222222222';

const bookingPayload = {
  pickup: { address: '1 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
  drop: { address: '2 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
  vehicle_type: 'mini_truck',
  helper_needed: false,
  item_description: 'crate',
};

async function makeAdmin(phone, role) {
  const hash = await bcrypt.hash('admin-pass-123', 4);
  await client.query(
    'INSERT INTO admins (name, phone, password_hash, role) VALUES ($1, $2, $3, $4)',
    [role === 'super_admin' ? 'Super' : 'Staff', phone, hash, role],
  );
  const idRow = await client.query('SELECT id FROM admins WHERE phone = $1', [phone]);
  adminIds.push(idRow.rows[0].id);
  const res = await request(app)
    .post('/api/admin/login')
    .send({ phone, password: 'admin-pass-123' });
  expect(res.status).toBe(200);
  return { id: idRow.rows[0].id, token: res.body.token };
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'AJ Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `AJ${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
  return idRow.rows[0].id;
}

async function seedPayment(grossRs = 1000, commRs = 150) {
  const b = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(b.status).toBe(201);
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  const ins = await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)
     RETURNING id`,
    [b.body.booking.id, u.rows[0].id, driverId, grossRs, grossRs - commRs, commRs],
  );
  return ins.rows[0].id;
}

const asSuper = (req) => req.set('Authorization', `Bearer ${superUser.token}`);
const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asUser = (req) => req.set('Authorization', `Bearer ${userTok}`);

const roleUrl = (suffix = '') => `/api/admin/control-center/roles${suffix}`;
const getRoles = () => asAdmin(request(app).get(roleUrl()));
const postRole = (body) => asSuper(request(app).post(roleUrl())).send(body);

const itRbac = (name, fn) =>
  it(name, async (ctx) => {
    if (!rbacReady) return ctx.skip();
    return fn(ctx);
  });

describeDb('rbac roles/permissions (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    rbacReady =
      (await tableExists(client, 'admin_roles')) &&
      (await tableExists(client, 'admin_permissions')) &&
      (await tableExists(client, 'admin_role_members'));
  });

  afterAll(async () => {
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list})
           AND action IN ('payment.adjust', 'setting.update')`,
      );
      await client.query(`DELETE FROM admin_audit_logs WHERE admin_id IN (${list})`);
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    superUser = await makeAdmin(nextPhone(), 'super_admin');
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userPhone = nextPhone();
    const u = await request(app)
      .post('/api/auth/register')
      .send({ name: 'AJ User', phone: userPhone, password: 'password123' });
    expect(u.status).toBe(201);
    userTok = u.body.token;
    driverId = await makeDriver(nextPhone());
  });

  it('management RBAC + catalog + empty list + validation 400s', async () => {
    // Catalog is registry-side: identical everywhere, admin-gated.
    expect((await request(app).get('/api/admin/control-center/permissions')).status).toBe(401);
    expect((await asUser(request(app).get('/api/admin/control-center/permissions'))).status).toBe(403);
    const cat = await asAdmin(request(app).get('/api/admin/control-center/permissions'));
    expect(cat.status).toBe(200);
    expect(cat.body.items).toEqual(PERMISSIONS);
    expect(cat.body.total).toBe(PERMISSIONS.length);

    // Empty roles list: truncate locally, guarded read on CI — same result.
    const list = await getRoles();
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(0);
    expect(list.body.items).toEqual([]);

    // Numeric/unknown ids -> 404 (empty table or missing table alike).
    expect((await asAdmin(request(app).get(roleUrl('/999')))).status).toBe(404);
    expect((await asAdmin(request(app).get(roleUrl('/abc')))).status).toBe(404);

    // Writes are super_admin.
    expect((await request(app).post(roleUrl())).status).toBe(401);
    expect((await asUser(request(app).post(roleUrl())).send({ name: 'x_role' })).status).toBe(403);
    expect((await asAdmin(request(app).post(roleUrl())).send({ name: 'x_role' })).status).toBe(403);
    expect((await asAdmin(request(app).put(roleUrl('/1'))).send({ description: 'd' })).status).toBe(403);
    expect((await asAdmin(request(app).delete(roleUrl('/1')))).status).toBe(403);
    expect(
      (await asAdmin(request(app).post(roleUrl('/1/members'))).send({ admin_id: UUID0 })).status,
    ).toBe(403);
    expect(
      (await asAdmin(request(app).delete(roleUrl(`/1/members/${UUID0}`)))).status,
    ).toBe(403);

    // Validation + catalog checks — all fire before any RBAC table access.
    const badName = await postRole({ name: 'X' });
    expect(badName.status).toBe(400);
    const badPermType = await postRole({ name: 'ok_role', permissions: 'settings.read' });
    expect(badPermType.status).toBe(400);
    const unknownPerm = await postRole({ name: 'ok_role', permissions: ['bogus.perm'] });
    expect(unknownPerm.status).toBe(400);
    expect(unknownPerm.body.error).toBe('unknown_permission');
    expect(unknownPerm.body.permissions).toEqual(['bogus.perm']);
    const emptyUpdate = await asSuper(request(app).put(roleUrl('/1'))).send({});
    expect(emptyUpdate.status).toBe(400);
  });

  itRbac('role lifecycle: create, grant, update, revoke, delete', async () => {
    const created = await postRole({
      name: 'recon_agent',
      description: 'Runs reconciliation for finance.',
      permissions: ['settings.read', 'reconciliation.manage'],
    });
    expect(created.status).toBe(201);
    expect(created.body.role.id).toBeGreaterThanOrEqual(1);
    expect(created.body.role.name).toBe('recon_agent');
    expect(created.body.role.is_system).toBe(false);
    expect(created.body.role.permissions).toEqual([
      'reconciliation.manage',
      'settings.read',
    ]);
    expect(created.body.role.member_ids).toEqual([]);
    const roleId = created.body.role.id;

    const dup = await postRole({ name: 'recon_agent', permissions: [] });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('role_exists');
    expect(dup.body.role_id).toBe(roleId);

    const list = await getRoles();
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].id).toBe(roleId);
    const one = await asAdmin(request(app).get(roleUrl(`/${roleId}`)));
    expect(one.status).toBe(200);
    expect(one.body.role.description).toBe('Runs reconciliation for finance.');

    // Membership: grant, duplicate 409, unknown admin 404.
    const grant = await asSuper(
      request(app).post(roleUrl(`/${roleId}/members`)),
    ).send({ admin_id: adminUser.id });
    expect(grant.status).toBe(200);
    expect(grant.body.role.member_ids).toEqual([adminUser.id]);
    const again = await asSuper(
      request(app).post(roleUrl(`/${roleId}/members`)),
    ).send({ admin_id: adminUser.id });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_member');
    const noAdmin = await asSuper(
      request(app).post(roleUrl(`/${roleId}/members`)),
    ).send({ admin_id: UUID_NX });
    expect(noAdmin.status).toBe(404);
    expect(noAdmin.body.error).toBe('admin_not_found');

    // Update REPLACES the permission set (not merge).
    const upd = await asSuper(request(app).put(roleUrl(`/${roleId}`))).send({
      description: 'Read-only finance view.',
      permissions: ['reports.read'],
    });
    expect(upd.status).toBe(200);
    expect(upd.body.role.permissions).toEqual(['reports.read']);
    expect(upd.body.role.description).toBe('Read-only finance view.');
    expect(upd.body.role.member_ids).toEqual([adminUser.id]); // members kept
    const updBadPerm = await asSuper(request(app).put(roleUrl(`/${roleId}`))).send({
      permissions: ['nope.perm'],
    });
    expect(updBadPerm.status).toBe(400);

    // Revoke: 200, then 404; bad uuid -> 404.
    const revoke = await asSuper(request(app).delete(roleUrl(`/${roleId}/members/${adminUser.id}`)));
    expect(revoke.status).toBe(200);
    expect(revoke.body.role.member_ids).toEqual([]);
    const revoke2 = await asSuper(request(app).delete(roleUrl(`/${roleId}/members/${adminUser.id}`)));
    expect(revoke2.status).toBe(404);
    expect(revoke2.body.error).toBe('not_member');
    const badUuid = await asSuper(request(app).delete(roleUrl(`/${roleId}/members/not-a-uuid`)));
    expect(badUuid.status).toBe(404);

    // Delete cascades: role gone, list empty, repeat delete 404.
    const del = await asSuper(request(app).delete(roleUrl(`/${roleId}`)));
    expect(del.status).toBe(200);
    const after = await getRoles();
    expect(after.body.total).toBe(0);
    const del2 = await asSuper(request(app).delete(roleUrl(`/${roleId}`)));
    expect(del2.status).toBe(404);
  });

  itRbac('requirePermission enforcement: opt-in roles scope a tier admin', async () => {
    // (a) No memberships -> legacy tier behaviour everywhere.
    const fallbackSettings = await asAdmin(
      request(app).get('/api/admin/control-center/settings'),
    );
    expect(fallbackSettings.status).toBe(200);
    const fallbackDash = await asAdmin(
      request(app).get('/api/admin/control-center/dashboard'),
    );
    expect(fallbackDash.status).toBe(200);

    // (b) Grant a role WITHOUT the needed permissions -> denied.
    const role = await postRole({
      name: 'scoped_ops',
      permissions: ['reconciliation.manage'],
    });
    expect(role.status).toBe(201);
    const roleId = role.body.role.id;
    const grant = await asSuper(
      request(app).post(roleUrl(`/${roleId}/members`)),
    ).send({ admin_id: adminUser.id });
    expect(grant.status).toBe(200);

    const deniedSettings = await asAdmin(
      request(app).get('/api/admin/control-center/settings'),
    );
    expect(deniedSettings.status).toBe(403);
    expect(deniedSettings.body.error).toBe('forbidden');
    const deniedDash = await asAdmin(
      request(app).get('/api/admin/control-center/dashboard'),
    );
    expect(deniedDash.status).toBe(403);
    const deniedAdjust = await asAdmin(
      request(app).post('/api/admin/adjustments'),
    ).send({ payment_id: UUID0, commission_delta_paise: 100, earning_delta_paise: 0, reason: 'blocked before handler' });
    expect(deniedAdjust.status).toBe(403); // gate fires before any validation

    // super_admin bypasses the granular gate while the role admin is denied.
    const superOk = await asSuper(request(app).get('/api/admin/control-center/settings'));
    expect(superOk.status).toBe(200);

    // (c) Add the permissions -> the same calls now pass.
    const upd = await asSuper(request(app).put(roleUrl(`/${roleId}`))).send({
      permissions: ['reconciliation.manage', 'settings.read', 'ledger.read', 'adjustment.create'],
    });
    expect(upd.status).toBe(200);
    expect((await asAdmin(request(app).get('/api/admin/control-center/settings'))).status).toBe(200);
    expect((await asAdmin(request(app).get('/api/admin/control-center/dashboard'))).status).toBe(200);

    const pid = await seedPayment();
    const allowed = await asAdmin(request(app).post('/api/admin/adjustments')).send({
      payment_id: pid,
      commission_delta_paise: 250,
      earning_delta_paise: 0,
      reason: 'rbac scoped grant applied',
    });
    expect(allowed.status).toBe(201);
    expect(allowed.body.mode).toBe('auto');

    // (d) Revoke -> back to legacy fallback (no memberships = full tier).
    const revoke = await asSuper(request(app).delete(roleUrl(`/${roleId}/members/${adminUser.id}`)));
    expect(revoke.status).toBe(200);
    expect(
      (await asAdmin(request(app).get('/api/admin/control-center/settings'))).status,
    ).toBe(200);
  });
});

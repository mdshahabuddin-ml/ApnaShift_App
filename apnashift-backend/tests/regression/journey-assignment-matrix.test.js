// Assignment-path regression net: decline/re-dispatch, commission-due
// gate, RBAC on dispatch endpoints, customer cancel matrix, and the
// double-accept race.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../../src/app.js';
import {
  applyTestSchema,
  truncateAll,
  makeTestClient,
  hasTestDb,
  tableExists,
} from '../helpers/db.js';
import { createJourney, nextPhone } from './helpers/journey.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const client = hasTestDb ? makeTestClient() : null;

describeDb('regression: assignment matrix (DB)', () => {
  let J;
  let admin;
  let superAdmin;

  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    J = createJourney(client);
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    admin = await J.createAdmin(nextPhone());
    superAdmin = await J.createAdmin(nextPhone(), 'super_admin');
  });

  afterEach(() => {
    delete process.env.COMMISSION_DUE_LIMIT;
  });

  it('decline keeps pending; decliner hidden; re-dispatch → other driver accepts', async () => {
    const user = await J.makeUser(nextPhone());
    const driverA = await J.createVerifiedDriver(nextPhone());
    const driverB = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);

    const decline = await request(app)
      .post(`/api/driver/bookings/${booking.id}/decline`)
      .set('Authorization', `Bearer ${driverA.token}`);
    expect(decline.status).toBe(200);
    expect(decline.body).toMatchObject({ ok: true, declined: true, booking_id: booking.id });

    const row = await J.bookingRow(booking.id);
    expect(row.status).toBe('pending');
    expect(row.driver_id).toBeNull();

    const forA = await request(app)
      .get('/api/driver/bookings/available?limit=20')
      .set('Authorization', `Bearer ${driverA.token}`);
    expect(forA.body.bookings.map((b) => b.id)).not.toContain(booking.id);

    const forB = await request(app)
      .get('/api/driver/bookings/available?limit=20')
      .set('Authorization', `Bearer ${driverB.token}`);
    expect(forB.body.bookings.map((b) => b.id)).toContain(booking.id);

    const accept = await request(app)
      .patch(`/api/driver/bookings/${booking.id}/accept`)
      .set('Authorization', `Bearer ${driverB.token}`);
    expect(accept.status).toBe(200);
    const acceptedRow = await J.bookingRow(booking.id);
    expect(acceptedRow.status).toBe('accepted');
    expect(acceptedRow.driver_id).toBe(driverB.id);
  });

  it('commission gate blocks self-accept 403; admin assign unaffected; clears without limit', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const seeded = await J.createBooking(user.token);
    await J.acceptAndDeliver(user.token, driver.token, seeded.id);

    process.env.COMMISSION_DUE_LIMIT = '0';
    const blockedBooking = await J.createBooking(user.token);
    const gated = await request(app)
      .patch(`/api/driver/bookings/${blockedBooking.id}/accept`)
      .set('Authorization', `Bearer ${driver.token}`);
    expect(gated.status).toBe(403);
    expect(gated.body.error).toBe('commission_limit_exceeded');
    expect(gated.body).toHaveProperty('outstanding_rs');
    expect(gated.body).toHaveProperty('limit_rs');

    const adminAssigned = await J.createBooking(user.token);
    const assign = await request(app)
      .patch(`/api/admin/bookings/${adminAssigned.id}/assign`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ driver_id: driver.id });
    expect(assign.status).toBe(200);
    expect(assign.body.booking.status).toBe('accepted');

    delete process.env.COMMISSION_DUE_LIMIT;
    const cleared = await request(app)
      .patch(`/api/driver/bookings/${blockedBooking.id}/accept`)
      .set('Authorization', `Bearer ${driver.token}`);
    expect(cleared.status).toBe(200);
  });

  it('dispatch RBAC: anon/user/driver denied 401/403; plain admin allowed', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);
    const payload = { driver_id: driver.id };

    const anon = await request(app)
      .patch(`/api/admin/bookings/${booking.id}/assign`)
      .send(payload);
    expect(anon.status).toBe(401);

    const asUser = await request(app)
      .patch(`/api/admin/bookings/${booking.id}/assign`)
      .set('Authorization', `Bearer ${user.token}`)
      .send(payload);
    expect(asUser.status).toBe(403);
    expect(asUser.body.error).toBe('forbidden');

    const asDriver = await request(app)
      .patch(`/api/admin/bookings/${booking.id}/assign`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send(payload);
    expect(asDriver.status).toBe(403);
    expect(asDriver.body.error).toBe('forbidden');

    const asAdmin = await request(app)
      .patch(`/api/admin/bookings/${booking.id}/assign`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send(payload);
    expect(asAdmin.status).toBe(200);

    const asSuper = await J.createBooking(user.token);
    const superAssign = await request(app)
      .patch(`/api/admin/bookings/${asSuper.id}/assign`)
      .set('Authorization', `Bearer ${superAdmin.token}`)
      .send(payload);
    expect(superAssign.status).toBe(200);
  });

  it('requirePermission deny path: membership without settings.read → 403; super_admin passes', async (ctx) => {
    const rbacReady =
      (await tableExists(client, 'admin_roles')) &&
      (await tableExists(client, 'admin_permissions')) &&
      (await tableExists(client, 'admin_role_members'));
    if (!rbacReady) return ctx.skip();

    const beforeGrant = await request(app)
      .get('/api/admin/control-center/settings')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(beforeGrant.status).toBe(200);

    const roleRes = await request(app)
      .post('/api/admin/control-center/roles')
      .set('Authorization', `Bearer ${superAdmin.token}`)
      .send({ name: 'reg_read_only', permissions: ['reports.read'] });
    expect([200, 201]).toContain(roleRes.status);
    let roleId = roleRes.body.role?.id ?? roleRes.body.id;
    if (!roleId) {
      const found = await client.query('SELECT id FROM admin_roles WHERE name = $1', [
        'reg_read_only',
      ]);
      roleId = found.rows[0].id;
    }

    const grant = await request(app)
      .post(`/api/admin/control-center/roles/${roleId}/members`)
      .set('Authorization', `Bearer ${superAdmin.token}`)
      .send({ admin_id: admin.id });
    expect([200, 201]).toContain(grant.status);

    const afterGrant = await request(app)
      .get('/api/admin/control-center/settings')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(afterGrant.status).toBe(403);
    expect(afterGrant.body.error).toBe('forbidden');

    const superSettings = await request(app)
      .get('/api/admin/control-center/settings')
      .set('Authorization', `Bearer ${superAdmin.token}`);
    expect(superSettings.status).toBe(200);
  });

  it('cancel matrix: pending/accepted cancel with metadata; arrived/in_transit 409; guards', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());

    const b1 = await J.createBooking(user.token);
    const c1 = await request(app)
      .patch(`/api/bookings/${b1.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'changed_plan' });
    expect(c1.status).toBe(200);
    expect(c1.body.booking.status).toBe('cancelled');
    expect(c1.body.booking.cancellation).toMatchObject({
      reason: 'changed_plan',
      cancelled_by: 'user',
    });
    expect(c1.body.booking.cancellation.cancelled_at).toBeTruthy();

    const bellAfterPending = await request(app)
      .get('/api/notifications?limit=50')
      .set('Authorization', `Bearer ${driver.token}`);
    expect(
      bellAfterPending.body.items.filter((n) => n.type === 'booking_cancelled'),
    ).toHaveLength(0);

    const b2 = await J.createBooking(user.token);
    await J.acceptBooking(driver.token, b2.id);
    const c2 = await request(app)
      .patch(`/api/bookings/${b2.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'driver_issue' });
    expect(c2.status).toBe(200);
    expect(c2.body.booking.status).toBe('cancelled');

    const bellAfterAccepted = await request(app)
      .get('/api/notifications?limit=50')
      .set('Authorization', `Bearer ${driver.token}`);
    expect(
      bellAfterAccepted.body.items.filter((n) => n.type === 'booking_cancelled'),
    ).toHaveLength(1);

    const b3 = await J.createBooking(user.token);
    await J.acceptBooking(driver.token, b3.id);
    await J.advance(driver.token, b3.id, 'arrived', user.token);
    const c3 = await request(app)
      .patch(`/api/bookings/${b3.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'changed_plan' });
    expect(c3.status).toBe(409);
    expect(c3.body.error).toBe('invalid_transition');

    const b4 = await J.createBooking(user.token);
    await J.acceptBooking(driver.token, b4.id);
    await J.advance(driver.token, b4.id, 'arrived', user.token);
    await J.advance(driver.token, b4.id, 'in_transit', user.token);
    const c4 = await request(app)
      .patch(`/api/bookings/${b4.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'changed_plan' });
    expect(c4.status).toBe(409);
    expect(c4.body.error).toBe('invalid_transition');

    const b5 = await J.createBooking(user.token);
    const badReason = await request(app)
      .patch(`/api/bookings/${b5.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'no_really' });
    expect(badReason.status).toBe(400);
    expect(badReason.body.error).toBe('validation_failed');

    const doubleCancel = await request(app)
      .patch(`/api/bookings/${b1.id}/cancel`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ reason: 'changed_plan' });
    expect(doubleCancel.status).toBe(409);
    expect(doubleCancel.body.error).toBe('invalid_transition');

    const anonCancel = await request(app)
      .patch(`/api/bookings/${b5.id}/cancel`)
      .send({ reason: 'changed_plan' });
    expect(anonCancel.status).toBe(401);

    const driverRoleCancel = await request(app)
      .patch(`/api/bookings/${b5.id}/cancel`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ reason: 'changed_plan' });
    expect(driverRoleCancel.status).toBe(403);
    expect(driverRoleCancel.body.error).toBe('forbidden');
  });

  it('double-accept race: one driver wins 200, the other 409 already_accepted', async () => {
    const user = await J.makeUser(nextPhone());
    const d1 = await J.createVerifiedDriver(nextPhone());
    const d2 = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);

    const [r1, r2] = await Promise.all([
      request(app)
        .patch(`/api/driver/bookings/${booking.id}/accept`)
        .set('Authorization', `Bearer ${d1.token}`),
      request(app)
        .patch(`/api/driver/bookings/${booking.id}/accept`)
        .set('Authorization', `Bearer ${d2.token}`),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.body.error).toBe('already_accepted');
    const row = await J.bookingRow(booking.id);
    expect([d1.id, d2.id]).toContain(row.driver_id);
  });
});

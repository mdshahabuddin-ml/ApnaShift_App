// Super Admin Control Center (Phase C): settlement dashboard KPIs + payout
// calculator. DB suite; the MSSQL-only payout tables (011) are guarded in
// the service — CI's PG reports empty queues instead of 500, so assertions
// here only cover behaviour identical on both engines (plus one
// admin_settings-gated threshold test that skips when the table is absent).
// Run: npx vitest run tests/control-center.test.js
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
import { setSetting } from '../src/services/settings.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let settingsReady = false;
let phoneSeq = 9893000000;
const nextPhone = () => String((phoneSeq += 1));

let superAdmin;
let adminUser;
let userTok;
let userPhone;
let driverId;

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
  const res = await request(app)
    .post('/api/admin/login')
    .send({ phone, password: 'admin-pass-123' });
  expect(res.status).toBe(200);
  return { id: idRow.rows[0].id, token: res.body.token };
}

async function makeUserToken(phone) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'CC User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'CC Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `CC${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
  return idRow.rows[0].id;
}

const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);

async function createBooking() {
  const res = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(res.status).toBe(201);
  return res.body.booking.id;
}

// Direct payment row (cash, pending, unallocated) — precise fixture without
// the full delivery flow; numbers below stay exact integers in rupees.
async function addPayment(bookingId, grossRs, commRs) {
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)`,
    [bookingId, u.rows[0].id, driverId, grossRs, grossRs - commRs, commRs],
  );
}

async function addAdjustment(paymentId, deltaPaise) {
  await client.query(
    `INSERT INTO payment_adjustments (payment_id, commission_delta_paise, earning_delta_paise, reason)
     VALUES ($1, $2, 0, 'dashboard correction')`,
    [paymentId, deltaPaise],
  );
}

function calculate(body) {
  return request(app)
    .post('/api/admin/control-center/payouts/calculate')
    .set('Authorization', `Bearer ${adminUser.token}`)
    .send(body);
}

function getDashboard() {
  return asAdmin(request(app).get('/api/admin/control-center/dashboard'));
}

describeDb('control center (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    settingsReady = await tableExists(client, 'admin_settings');
  });

  afterAll(async () => {
    // Leave shared-config state clean for later suites (same precedent as
    // commission-rules.test.js): only the key THIS suite overrides.
    if (settingsReady) {
      await client.query(
        `DELETE FROM admin_settings WHERE key = 'settlement.auto_approve_threshold_paise'`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    superAdmin = await makeAdmin(nextPhone(), 'super_admin');
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userPhone = nextPhone();
    userTok = await makeUserToken(userPhone);
    driverId = await makeDriver(nextPhone());
  });

  it('RBAC — anon 401, rider 403, admin 200 on both endpoints', async () => {
    expect((await request(app).get('/api/admin/control-center/dashboard')).status).toBe(401);
    expect(
      (await request(app).post('/api/admin/control-center/payouts/calculate')).status,
    ).toBe(401);
    expect(
      (await request(app)
        .get('/api/admin/control-center/dashboard')
        .set('Authorization', `Bearer ${userTok}`)).status,
    ).toBe(403);
    expect(
      (await request(app)
        .post('/api/admin/control-center/payouts/calculate')
        .set('Authorization', `Bearer ${userTok}`)
        .send({ driver_id: driverId })).status,
    ).toBe(403);
    const res = await getDashboard();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('dashboard — collections, derived outstanding, settlements, queues, settings', async () => {
    const b1 = await createBooking();
    const b2 = await createBooking();
    await addPayment(b1, 1000, 150);
    await addPayment(b2, 2000, 300);
    const p1 = await client.query('SELECT id FROM payments WHERE booking_id = $1', [b1]);
    await addAdjustment(p1.rows[0].id, 500);
    const st = await asAdmin(request(app).post('/api/admin/settlements')).send({
      driver_id: driverId,
      amount_rs: 100,
      method: 'cash',
    });
    expect(st.status).toBe(201);

    const res = await getDashboard();
    expect(res.status).toBe(200);
    const d = res.body;
    expect(d.generated_at).toBeTruthy();
    expect(d.collections.payments_count).toBe(2);
    expect(d.collections.drivers_with_payments).toBe(1);
    expect(d.collections.gross_rs).toBe(3000);
    expect(d.collections.commission_rs).toBe(450);
    expect(d.collections.adjustments.commission_paise).toBe(500);
    expect(d.collections.adjustments.earning_paise).toBe(0);
    // 450 commission + 5 adjustment - 100 settled = 355 outstanding.
    expect(d.outstanding.total_rs).toBe(355);
    expect(d.outstanding.drivers_owed).toBe(1);
    expect(d.outstanding.drivers_clear).toBe(0);
    expect(d.outstanding.top).toHaveLength(1);
    expect(d.outstanding.top[0].driver_id).toBe(driverId);
    expect(d.outstanding.top[0].outstanding_rs).toBe(355);
    expect(d.settlements.count).toBe(1);
    expect(d.settlements.total_rs).toBe(100);
    expect(d.settlements.recent).toHaveLength(1);
    expect(d.settlements.recent[0].amount_rs).toBe(100);
    expect(d.settlements.recent[0].method).toBe('cash');
    expect(d.payouts.by_status).toEqual([]);
    expect(d.payouts.open_count).toBe(0);
    expect(d.payouts.completed_rs).toBe(0);
    expect(d.approvals.pending).toBe(0);
    expect(d.settings).toEqual({ auto_approve_threshold_paise: 0, default_method: 'upi' });
  });

  it('payout calculator — suggested amount = outstanding, threshold-zero policy', async () => {
    await addPayment(await createBooking(), 1000, 150);
    const res = await calculate({ driver_id: driverId });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const { driver, balance, calculator } = res.body;
    expect(driver.id).toBe(driverId);
    expect(driver.name).toBeTruthy();
    expect(balance.commission_rs).toBe(150);
    expect(balance.outstanding_rs).toBe(150);
    expect(calculator.amount_rs).toBe(150);
    expect(calculator.method).toBe('upi');
    expect(calculator.reference_no).toBeNull();
    expect(calculator.validation.amount_provided).toBe(false);
    expect(calculator.validation.within_outstanding).toBeNull();
    expect(calculator.approval.auto_approve_threshold_paise).toBe(0);
    expect(calculator.approval.requires_approval).toBe(true);
    expect(calculator.approval.reason).toBe('threshold_zero');
  });

  it('payout calculator — explicit amount: within vs exceeds, method override', async () => {
    await addPayment(await createBooking(), 1000, 150);
    const ok = await calculate({ driver_id: driverId, amount_rs: 100, method: 'cash' });
    expect(ok.status).toBe(200);
    expect(ok.body.calculator.amount_rs).toBe(100);
    expect(ok.body.calculator.method).toBe('cash');
    expect(ok.body.calculator.validation).toEqual({
      amount_provided: true,
      within_outstanding: true,
      exceeds_by_rs: 0,
    });
    const over = await calculate({ driver_id: driverId, amount_rs: 500 });
    expect(over.status).toBe(200);
    expect(over.body.calculator.validation).toEqual({
      amount_provided: true,
      within_outstanding: false,
      exceeds_by_rs: 350,
    });
    expect(over.body.calculator.method).toBe('upi');
  });

  it('payout calculator — validation 400s + unknown driver 404', async () => {
    expect((await calculate({})).status).toBe(400);
    expect((await calculate({ driver_id: 'not-a-uuid' })).status).toBe(400);
    expect((await calculate({ driver_id: driverId, amount_rs: 0 })).status).toBe(400);
    expect((await calculate({ driver_id: driverId, amount_rs: -5 })).status).toBe(400);
    expect((await calculate({ driver_id: driverId, method: 'gold' })).status).toBe(400);
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await calculate({ driver_id: unknown })).status).toBe(404);
  });

  it('threshold setting drives approval policy + dashboard settings', async (ctx) => {
    if (!settingsReady) return ctx.skip();
    await setSetting('settlement.auto_approve_threshold_paise', 2000, superAdmin.id);
    await addPayment(await createBooking(), 1000, 150);

    const under = await calculate({ driver_id: driverId, amount_rs: 10 });
    expect(under.body.calculator.approval).toEqual({
      auto_approve_threshold_paise: 2000,
      requires_approval: false,
      reason: 'under_threshold',
    });

    const above = await calculate({ driver_id: driverId, amount_rs: 100 });
    expect(above.body.calculator.approval).toEqual({
      auto_approve_threshold_paise: 2000,
      requires_approval: true,
      reason: 'above_threshold',
    });

    const dash = await getDashboard();
    expect(dash.body.settings).toEqual({
      auto_approve_threshold_paise: 2000,
      default_method: 'upi',
    });
  });
});

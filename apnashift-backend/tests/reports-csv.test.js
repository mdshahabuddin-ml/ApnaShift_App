// CSV report exports (Phase I): RBAC + headers + validation, header-only
// responses on empty data, seeded rows with RFC-4180 escaping (comma +
// embedded quotes), range and filter behaviour. Everything here reads core
// tables only (payments/settlements/payment_adjustments/drivers) — the whole
// suite runs on CI's PG as well as local MSSQL.
// Run: npx vitest run tests/reports-csv.test.js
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
} from './helpers/db.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let phoneSeq = 9899000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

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

async function seedPayment(grossRs = 1000, commRs = 150, method = 'cash') {
  const b = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(b.status).toBe(201);
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  const ins = await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, 15)
     RETURNING id`,
    [b.body.booking.id, u.rows[0].id, driverId, grossRs, method, grossRs - commRs, commRs],
  );
  return ins.rows[0].id;
}

const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asUser = (req) => req.set('Authorization', `Bearer ${userTok}`);

const CSV_ROUTES = [
  '/api/admin/control-center/reports/payments.csv',
  '/api/admin/control-center/reports/settlements.csv',
  '/api/admin/control-center/reports/adjustments.csv',
  '/api/admin/control-center/reports/driver-balances.csv',
];

const csvOf = (res) =>
  typeof res.text === 'string' ? res.text : typeof res.body === 'string' ? res.body : '';

const dataLines = (res) => csvOf(res).split('\r\n').filter((l) => l.length > 0).slice(1);

const today = () => new Date().toISOString().slice(0, 10);

describeDb('reports CSV exports (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
  });

  afterAll(async () => {
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list}) AND action = 'payment.adjust'`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userPhone = nextPhone();
    const u = await request(app)
      .post('/api/auth/register')
      .send({ name: 'AJ User', phone: userPhone, password: 'password123' });
    expect(u.status).toBe(201);
    userTok = u.body.token;
    driverId = await makeDriver(nextPhone());
  });

  it('RBAC, headers, validation, and header-only CSV on empty data', async () => {
    for (const url of CSV_ROUTES) {
      expect((await request(app).get(url)).status).toBe(401);
      expect((await asUser(request(app).get(url))).status).toBe(403);

      const res = await asAdmin(request(app).get(url));
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain('attachment; filename=');
      expect(res.headers['content-disposition']).toContain('.csv');
      const text = csvOf(res);
      expect(text.length).toBeGreaterThan(0);
      expect(text.endsWith('\r\n')).toBe(true);
      // Header only — no data rows.
      expect(dataLines(res)).toEqual([]);
    }

    // Header shapes.
    const pay = await asAdmin(request(app).get(CSV_ROUTES[0]));
    expect(csvOf(pay).startsWith('payment_id,booking_id,driver_id,driver_name,')).toBe(true);
    const stl = await asAdmin(request(app).get(CSV_ROUTES[1]));
    expect(csvOf(stl).startsWith('settlement_id,driver_id,driver_name,amount_rs,')).toBe(true);
    const adj = await asAdmin(request(app).get(CSV_ROUTES[2]));
    expect(csvOf(adj).startsWith('adjustment_id,payment_id,driver_id,driver_name,')).toBe(true);
    const bal = await asAdmin(request(app).get(CSV_ROUTES[3]));
    expect(csvOf(bal).startsWith('driver_id,driver_name,phone,vehicle_type,')).toBe(true);

    // Validation (400 before any query): inverted range, bad date, bad enum.
    const inverted = await asAdmin(
      request(app).get(`${CSV_ROUTES[0]}?from=2026-11-09&to=2026-11-01`),
    );
    expect(inverted.status).toBe(400);
    const badDate = await asAdmin(request(app).get(`${CSV_ROUTES[0]}?from=yesterday`));
    expect(badDate.status).toBe(400);
    const badMethod = await asAdmin(
      request(app).get(`${CSV_ROUTES[0]}?payment_method=horse`),
    );
    expect(badMethod.status).toBe(400);
    const badDriver = await asAdmin(request(app).get(`${CSV_ROUTES[0]}?driver_id=nope`));
    expect(badDriver.status).toBe(400);
  });

  it('seeded rows, values, filters, and RFC-4180 escaping', async () => {
    const pid1 = await seedPayment(1000, 150, 'cash');
    await seedPayment(2000, 300, 'upi');
    await client.query(
      `INSERT INTO settlements (driver_id, amount, method, reference_no, admin_id, notes)
       VALUES ($1, 250, 'upi', 'REFCSV1', $2, 'week 45, big "one"')`,
      [driverId, adminUser.id],
    );
    await client.query(
      `INSERT INTO payment_adjustments (payment_id, commission_delta_paise, earning_delta_paise,
                                        reason, admin_id)
       VALUES ($1, 500, 0, 'said "redo", applied', $2)`,
      [pid1, adminUser.id],
    );

    // Payments: both rows, upi filter narrows to one, old range empties it.
    const pay = await asAdmin(request(app).get(CSV_ROUTES[0]));
    expect(pay.status).toBe(200);
    expect(dataLines(pay)).toHaveLength(2);
    expect(csvOf(pay)).toContain('AJ Driver');
    expect(csvOf(pay)).toContain('2000');
    const upi = await asAdmin(request(app).get(`${CSV_ROUTES[0]}?payment_method=upi`));
    expect(dataLines(upi)).toHaveLength(1);
    expect(csvOf(upi)).toContain(',upi,');
    const filtered = await asAdmin(
      request(app).get(`${CSV_ROUTES[0]}?from=2020-01-01&to=2020-01-31`),
    );
    expect(dataLines(filtered)).toEqual([]);
    const todayRange = await asAdmin(
      request(app).get(`${CSV_ROUTES[0]}?from=${today()}&to=${today()}`),
    );
    expect(dataLines(todayRange)).toHaveLength(2);

    // Settlements: notes with comma + quotes -> fully quoted, doubled quotes.
    const stl = await asAdmin(request(app).get(CSV_ROUTES[1]));
    expect(dataLines(stl)).toHaveLength(1);
    expect(csvOf(stl)).toContain('"week 45, big ""one"""');

    // Adjustments: escaped reason + paise delta.
    const adj = await asAdmin(request(app).get(CSV_ROUTES[2]));
    expect(dataLines(adj)).toHaveLength(1);
    expect(csvOf(adj)).toContain('"said ""redo"", applied"');
    expect(csvOf(adj)).toContain(',500,0,');
    const byPayment = await asAdmin(
      request(app).get(`${CSV_ROUTES[2]}?payment_id=${pid1}`),
    );
    expect(dataLines(byPayment)).toHaveLength(1);
    const noPayment = await asAdmin(
      request(app).get(
        `${CSV_ROUTES[2]}?payment_id=33333333-3333-3333-3333-333333333333`,
      ),
    );
    expect(dataLines(noPayment)).toEqual([]);

    // Driver balances: 150 + 300 commission + 500p adjustment = 455 owed.
    const bal = await asAdmin(request(app).get(CSV_ROUTES[3]));
    expect(dataLines(bal)).toHaveLength(1);
    expect(csvOf(bal)).toContain('AJ Driver');
    expect(csvOf(bal)).toContain('455,0,455');
  });
});

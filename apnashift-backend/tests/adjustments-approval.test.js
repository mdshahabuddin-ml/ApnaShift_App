// Payment adjustments control (Phase E): threshold-gated POST /adjustments
// (0 = never, default — direct path unchanged), maker-checker apply through
// the shared adjustPaymentTx core (due bump + frozen-week guard), and the
// GET adjustment journal. Threshold tests skip when admin_settings is absent
// (CI's PG never runs db/mssql/009).
// Run: npx vitest run tests/adjustments-approval.test.js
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
let phoneSeq = 9895000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

let maker;
let checker;
let adminUser;
let userTok;
let userPhone;
let driverId;

const UUID0 = '00000000-0000-0000-0000-000000000000';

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

async function makeUserToken(phone) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'AJ User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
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

const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asC = (req) => req.set('Authorization', `Bearer ${checker.token}`);

async function seedPayment(grossRs = 1000, commRs = 150) {
  const b = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(b.status).toBe(201);
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)`,
    [b.body.booking.id, u.rows[0].id, driverId, grossRs, grossRs - commRs, commRs],
  );
  const p = await client.query('SELECT id FROM payments WHERE driver_id = $1', [driverId]);
  return p.rows[0].id;
}

function postAdjust(body, req = asAdmin) {
  return req(request(app).post('/api/admin/adjustments')).send(body);
}

function adjustBody(paymentId, over = {}) {
  return {
    payment_id: paymentId,
    commission_delta_paise: 500,
    earning_delta_paise: 0,
    reason: 'control correction',
    ...over,
  };
}

async function commissionDue() {
  const r = await client.query('SELECT commission_due FROM drivers WHERE id = $1', [driverId]);
  return Number(r.rows[0].commission_due);
}

// Freeze the payment into a PAID week (Mon 2026-11-02 .. Sun 2026-11-08 —
// both engines' week_ck accept a real Monday).
async function freezePayment(paymentId) {
  const p = await client.query(
    `INSERT INTO settlement_periods
       (driver_id, week_start, week_end, gross_paise, commission_paise, earning_paise, status)
     VALUES ($1, '2026-11-02', '2026-11-08', 15000, 15000, 85000, 'PAID')
     RETURNING id`,
    [driverId],
  );
  await client.query(
    'INSERT INTO settlement_period_items (period_id, payment_id) VALUES ($1, $2)',
    [p.rows[0].id, paymentId],
  );
}

async function waitForAudit(action) {
  for (let i = 0; i < 40; i += 1) {
    const r = await client.query('SELECT COUNT(*) AS n FROM audit_logs WHERE action = $1', [
      action,
    ]);
    if (Number(r.rows[0].n) > 0) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  throw new Error(`audit ${action} not written`);
}

const itSettings = (name, fn) =>
  it(name, async (ctx) => {
    if (!settingsReady) return ctx.skip();
    return fn(ctx);
  });

describeDb('adjustments control (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    settingsReady = await tableExists(client, 'admin_settings');
  });

  afterAll(async () => {
    if (settingsReady) {
      await client.query(
        `DELETE FROM admin_settings WHERE key = 'adjustment.require_approval_above_paise'`,
      );
    }
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list})
           AND action IN ('payment.adjust', 'approval.create', 'setting.update')`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    maker = await makeAdmin(nextPhone(), 'super_admin');
    checker = await makeAdmin(nextPhone(), 'super_admin');
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userPhone = nextPhone();
    userTok = await makeUserToken(userPhone);
    driverId = await makeDriver(nextPhone());
  });

  it('RBAC + default path (threshold 0 = never) applies directly with due bump', async () => {
    expect((await request(app).post('/api/admin/adjustments')).status).toBe(401);
    expect(
      (await request(app)
        .post('/api/admin/adjustments')
        .set('Authorization', `Bearer ${userTok}`)
        .send(adjustBody(UUID0))).status,
    ).toBe(403);
    expect((await request(app).get('/api/admin/adjustments')).status).toBe(401);

    const pid = await seedPayment();
    const ok = await postAdjust(adjustBody(pid, { commission_delta_paise: 500 }));
    expect(ok.status).toBe(201);
    expect(ok.body.mode).toBe('auto');
    expect(Number(ok.body.adjustment.commission_delta_paise)).toBe(500);
    expect(ok.body.adjustment.admin_id).toBe(adminUser.id);
    expect(await commissionDue()).toBe(5); // 500 paise -> Rs 5

    // Parity guards kept from the old route: unknown payment 404, zero 400.
    const missing = await postAdjust(adjustBody(UUID0));
    expect(missing.status).toBe(404);
    const zero = await postAdjust(adjustBody(pid, { commission_delta_paise: 0, earning_delta_paise: 0 }));
    expect(zero.status).toBe(400);

    await waitForAudit('payment.adjust');
  });

  itSettings('threshold — over limit stages approval, boundary still direct', async () => {
    await setSetting('adjustment.require_approval_above_paise', 1000, maker.id);
    const pid = await seedPayment();

    const staged = await postAdjust(adjustBody(pid, { commission_delta_paise: 5000 }));
    expect(staged.status).toBe(201);
    expect(staged.body.mode).toBe('approval');
    expect(staged.body.approval.status).toBe('pending');
    expect(staged.body.approval.entity_type).toBe('payment_adjustment');
    expect(staged.body.approval.driver_id).toBe(driverId);
    expect(staged.body.approval.payload.commission_delta_paise).toBe(5000);

    const rows = await client.query('SELECT COUNT(*) AS n FROM payment_adjustments');
    expect(Number(rows.rows[0].n)).toBe(0); // nothing applied yet
    expect(await commissionDue()).toBe(0);

    // Boundary: exactly AT the threshold is NOT above it -> direct.
    const edge = await postAdjust(
      adjustBody(pid, { commission_delta_paise: 1000, reason: 'at the limit' }),
    );
    expect(edge.status).toBe(201);
    expect(edge.body.mode).toBe('auto');
    expect(await commissionDue()).toBe(10); // 1000 paise = Rs 10

    // Unknown payment still 404 while gated (staged path pre-check).
    const missing = await postAdjust(adjustBody(UUID0, { commission_delta_paise: 5000 }));
    expect(missing.status).toBe(404);
  });

  itSettings('approve applies the staged adjustment (shared core: due bump)', async () => {
    await setSetting('adjustment.require_approval_above_paise', 1000, maker.id);
    const pid = await seedPayment();
    const staged = await postAdjust(adjustBody(pid, { commission_delta_paise: 5000 }));
    const approvalId = staged.body.approval.id;

    const rv = await asC(
      request(app).post(`/api/admin/control-center/approvals/${approvalId}/review`),
    ).send({ decision: 'approve', review_note: 'checked the trip' });
    expect(rv.status).toBe(200);
    expect(rv.body.approval.status).toBe('applied');
    expect(rv.body.result.adjustment_id).toBeTruthy();

    const row = await client.query(
      'SELECT admin_id, reason FROM payment_adjustments WHERE id = $1',
      [rv.body.result.adjustment_id],
    );
    expect(row.rowCount).toBe(1);
    expect(row.rows[0].admin_id).toBe(checker.id); // reviewer applied it
    expect(await commissionDue()).toBe(50); // 5000 paise = Rs 50

    // The journal shows it with driver context.
    const list = await asAdmin(request(app).get('/api/admin/adjustments'));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].driver_id).toBe(driverId);
    expect(list.body.items[0].commission_delta_paise).toBe(5000);
  });

  itSettings('frozen week blocks approval apply; request stays pending', async () => {
    await setSetting('adjustment.require_approval_above_paise', 1000, maker.id);
    const pid = await seedPayment();
    await freezePayment(pid);
    const staged = await postAdjust(adjustBody(pid, { commission_delta_paise: 5000 }));
    const approvalId = staged.body.approval.id;

    const rv = await asC(
      request(app).post(`/api/admin/control-center/approvals/${approvalId}/review`),
    ).send({ decision: 'approve' });
    expect(rv.status).toBe(409);
    expect(rv.body.error).toBe('settlement_finalized');

    const ap = await client.query('SELECT status FROM settlement_approvals WHERE id = $1', [
      approvalId,
    ]);
    expect(ap.rows[0].status).toBe('pending'); // rollback kept it reviewable
    const rows = await client.query('SELECT COUNT(*) AS n FROM payment_adjustments');
    expect(Number(rows.rows[0].n)).toBe(0);
    expect(await commissionDue()).toBe(0);
  });

  it('GET /adjustments — journal filters + pagination', async () => {
    const pid1 = await seedPayment();
    await postAdjust(adjustBody(pid1, { commission_delta_paise: 100, reason: 'first fix' }));
    await postAdjust(adjustBody(pid1, { commission_delta_paise: 200, reason: 'second fix' }));
    // Second payment for the driver filter.
    const pid2 = await seedPayment();
    await postAdjust(adjustBody(pid2, { earning_delta_paise: 300, reason: 'earning fix' }));

    const list = (q = '') => asAdmin(request(app).get(`/api/admin/adjustments${q}`));
    const all = await list();
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3);
    expect(all.body.items).toHaveLength(3);

    const byPayment = await list(`?payment_id=${pid1}`);
    expect(byPayment.body.total).toBe(2);
    expect(byPayment.body.items.every((i) => i.payment_id === pid1)).toBe(true);
    expect(byPayment.body.items[0].driver_name).toBe('AJ Driver');

    const byDriver = await list(`?driver_id=${driverId}`);
    expect(byDriver.body.total).toBe(3);

    const paged = await list('?limit=2&page=2');
    expect(paged.body.items).toHaveLength(1);
    expect(paged.body.total).toBe(3);

    const bad = await list('?payment_id=nope');
    expect(bad.status).toBe(400);
  });
});

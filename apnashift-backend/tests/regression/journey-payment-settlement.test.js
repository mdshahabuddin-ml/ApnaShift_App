// Money end-to-end: COD weekly settlement math + finalize guards, UPI
// collected→owed→settled, 'online' rejection, adjustments maker-checker,
// reconciliation match/discrepancy, CSV row counts, reminder idempotency.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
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
import { createJourney, bookingPayload, nextPhone } from './helpers/journey.js';
import { toPaise, paiseToRs, pctToBps, splitFare } from '../../src/services/money.js';
import { setSetting } from '../../src/services/settings.js';
import { upsertTemplate } from '../../src/services/notificationTemplates.js';
import { weekStartIST } from '../../src/services/settlements.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const client = hasTestDb ? makeTestClient() : null;

function dataLines(csv) {
  const rows = csv.trimEnd().split('\r\n');
  return rows.slice(1);
}

describeDb('regression: payment + settlement journey (DB)', () => {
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

  const asAdmin = (req) => req.set('Authorization', `Bearer ${admin.token}`);
  const asSuper = (req) => req.set('Authorization', `Bearer ${superAdmin.token}`);

  it('COD → confirm-cash → weekly generate (math) → partial → PAID → overpay 409 + CSV', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token, { payment_method: 'cash' });
    await J.acceptAndDeliver(user.token, driver.token, booking.id);

    const pendingPay = await J.paymentByBooking(booking.id);
    expect(pendingPay.payment_method).toBe('cash');
    expect(pendingPay.payment_status).toBe('pending');

    const confirm = await request(app)
      .post(`/api/driver/payments/${pendingPay.id}/confirm-cash`)
      .set('Authorization', `Bearer ${driver.token}`);
    expect(confirm.status).toBe(200);
    expect(confirm.body.payment.payment_status).toBe('collected');

    const gen = await J.generateSettlementPeriod(admin.token, driver.id);
    expect(gen.created).toHaveLength(1);
    const periodId = gen.created[0].id;

    const expected = splitFare(toPaise(booking.price_rs), pctToBps(15));
    const periodRow = await client.query(
      'SELECT commission_paise, status FROM settlement_periods WHERE id = $1',
      [periodId],
    );
    expect(periodRow.rowCount).toBe(1);
    expect(Number(periodRow.rows[0].commission_paise)).toBe(expected.commissionPaise);
    expect(periodRow.rows[0].status).toBe('DUE');

    const regen = await J.generateSettlementPeriod(admin.token, driver.id);
    expect(regen.created).toHaveLength(0);
    const periodCount = await client.query(
      'SELECT COUNT(*) AS n FROM settlement_periods WHERE driver_id = $1',
      [driver.id],
    );
    expect(Number(periodCount.rows[0].n)).toBe(1);

    const half = Math.ceil(expected.commissionPaise / 2);
    const part = await asAdmin(
      request(app).post(`/api/admin/settlement-periods/${periodId}/payments`),
    ).send({ amount_rs: paiseToRs(half), method: 'cash' });
    expect(part.status).toBe(201);
    expect(part.body.period.status).toBe('PARTIALLY_PAID');
    expect(toPaise(part.body.outstanding_rs)).toBe(expected.commissionPaise - half);

    const rest = await asAdmin(
      request(app).post(`/api/admin/settlement-periods/${periodId}/payments`),
    ).send({
      amount_rs: paiseToRs(expected.commissionPaise - half),
      method: 'upi',
      reference_no: 'REG-WEEK-1',
    });
    expect(rest.status).toBe(201);
    expect(rest.body.period.status).toBe('PAID');
    expect(rest.body.outstanding_rs).toBe(0);

    const overpay = await asAdmin(
      request(app).post(`/api/admin/settlement-periods/${periodId}/payments`),
    ).send({ amount_rs: 1, method: 'cash' });
    expect(overpay.status).toBe(409);
    expect(overpay.body.error).toBe('settlement_finalized');

    const payCsv = await asAdmin(
      request(app).get('/api/admin/control-center/reports/payments.csv'),
    );
    expect(payCsv.status).toBe(200);
    expect(payCsv.headers['content-type']).toContain('text/csv');
    expect(payCsv.headers['content-disposition']).toContain('attachment');
    expect(dataLines(payCsv.text)).toHaveLength(1);

    const setCsv = await asAdmin(
      request(app).get('/api/admin/control-center/reports/settlements.csv'),
    );
    expect(setCsv.status).toBe(200);
    expect(dataLines(setCsv.text)).toHaveLength(2);
  });

  it('UPI → collected on delivery → ledger owed → settled; online method rejected', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);
    expect(booking.payment_method).toBe('upi');
    await J.acceptAndDeliver(user.token, driver.token, booking.id);

    const pay = await J.paymentByBooking(booking.id);
    expect(pay.payment_status).toBe('collected');

    const ledger = await asAdmin(
      request(app).get(`/api/admin/ledger?driver_id=${driver.id}`),
    );
    expect(ledger.status).toBe(200);
    const entry = ledger.body.payments.find((p) => p.booking_id === booking.id);
    expect(entry).toBeTruthy();
    expect(entry.settlement_status).toBe('owed');

    const owedCommissionRs = paiseToRs(
      splitFare(toPaise(booking.price_rs), pctToBps(15)).commissionPaise,
    );
    const settle = await asAdmin(request(app).post('/api/admin/settlements')).send({
      driver_id: driver.id,
      amount_rs: owedCommissionRs,
      method: 'upi',
      reference_no: 'REG-UPI-1',
    });
    expect(settle.status).toBe(201);

    const over = await asAdmin(request(app).post('/api/admin/settlements')).send({
      driver_id: driver.id,
      amount_rs: 1,
      method: 'upi',
      reference_no: 'REG-UPI-2',
    });
    expect(over.status).toBe(409);

    const online = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .send(bookingPayload({ payment_method: 'online' }));
    expect(online.status).toBe(400);
    expect(online.body.error).toBe('validation_failed');
  });

  it('adjustments: threshold stages to approval; reviewer applies; journal append-only', async () => {
    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);
    await J.acceptAndDeliver(user.token, driver.token, booking.id);
    const pay = await J.paymentByBooking(booking.id);

    await setSetting('adjustment.require_approval_above_paise', 1000, admin.id);

    const driverBefore = await client.query(
      'SELECT commission_due FROM drivers WHERE id = $1',
      [driver.id],
    );

    const staged = await asAdmin(request(app).post('/api/admin/adjustments')).send({
      payment_id: pay.id,
      commission_delta_paise: 5000,
      earning_delta_paise: -5000,
      reason: 'regression staged adjustment',
    });
    expect(staged.status).toBe(201);
    expect(staged.body.mode).toBe('approval');
    expect(staged.body.approval.status).toBe('pending');

    const journalBefore = await asAdmin(request(app).get('/api/admin/adjustments'));
    expect(journalBefore.body.total).toBe(0);

    const driverMid = await client.query('SELECT commission_due FROM drivers WHERE id = $1', [
      driver.id,
    ]);
    expect(driverMid.rows[0].commission_due).toEqual(driverBefore.rows[0].commission_due);

    let approvalId = staged.body.approval?.id ?? staged.body.approval_id;
    if (!approvalId) {
      const pending = await client.query(
        "SELECT id FROM settlement_approvals WHERE status = 'pending'",
      );
      approvalId = pending.rows[0].id;
    }

    const review = await asSuper(
      request(app).post(`/api/admin/control-center/approvals/${approvalId}/review`),
    ).send({ decision: 'approve', review_note: 'regression approve' });
    expect(review.status).toBe(200);
    const reviewStatus = review.body.approval?.status ?? review.body.status;
    expect(reviewStatus).toBe('applied');

    const journalAfter = await asAdmin(request(app).get('/api/admin/adjustments'));
    expect(journalAfter.body.total).toBe(1);
    expect(journalAfter.body.items[0]).toMatchObject({
      driver_id: driver.id,
      commission_delta_paise: 5000,
    });

    const driverAfter = await client.query('SELECT commission_due FROM drivers WHERE id = $1', [
      driver.id,
    ]);
    expect(Number(driverAfter.rows[0].commission_due)).toBeCloseTo(
      Number(driverBefore.rows[0].commission_due) + 50,
      2,
    );
  });

  it('reconciliation: exact match run and discrepancy run', async (ctx) => {
    const reconReady =
      (await tableExists(client, 'payment_reconciliation')) &&
      (await tableExists(client, 'reconciliation_items'));
    if (!reconReady) return ctx.skip();

    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const pids = [];
    for (let i = 0; i < 3; i += 1) {
      const booking = await J.createBooking(user.token);
      const u = await client.query('SELECT id FROM users WHERE phone = $1', [user.user.phone]);
      const ins = await client.query(
        `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                               payment_status, driver_earning, platform_commission, commission_pct)
         VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)
         RETURNING id`,
        [booking.id, u.rows[0].id, driver.id, 1000, 850, 150],
      );
      pids.push(ins.rows[0].id);
    }

    const window = {
      period_start: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
      period_end: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    };

    const match = await asSuper(
      request(app).post('/api/admin/control-center/reconciliation'),
    ).send({
      source: 'manual',
      ...window,
      rows: [
        { payment_id: pids[0], amount_rs: 1000 },
        { payment_id: pids[1], amount_rs: 1000 },
        { payment_id: pids[2], amount_rs: 1000 },
      ],
    });
    expect(match.status).toBe(201);
    expect(match.body.run.status).toBe('matched');
    expect(match.body.run.variance_paise).toBe(0);
    expect(match.body.items_created).toBe(3);

    const detail = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${match.body.run.id}`),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.item_counts).toEqual({ matched: 3 });

    const discrepancy = await asSuper(
      request(app).post('/api/admin/control-center/reconciliation'),
    ).send({
      source: 'bank_statement',
      ...window,
      tolerance_paise: 10,
      rows: [
        { payment_id: pids[0], amount_rs: 1000.04 },
        { reference: 'REG-UPI-9', amount_rs: 55 },
      ],
    });
    expect(discrepancy.status).toBe(201);
    expect(discrepancy.body.run.status).toBe('discrepancy');
    expect(discrepancy.body.run.variance_paise).not.toBe(0);
    expect(discrepancy.body.items_created).toBeGreaterThan(0);
  });

  it('settlement reminders: run twice → second run dedupes (sent 0)', async (ctx) => {
    const ready =
      (await tableExists(client, 'admin_settings')) &&
      (await tableExists(client, 'notification_templates'));
    if (!ready) return ctx.skip();

    const user = await J.makeUser(nextPhone());
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token, { payment_method: 'cash' });
    await J.acceptAndDeliver(user.token, driver.token, booking.id);

    await setSetting('notifications.settlement_reminder_enabled', true, superAdmin.id);
    await upsertTemplate(
      {
        key: 'settlement.due',
        channel: 'push',
        title: 'Settlement due',
        body: 'Hi {{driver_name}}, Rs {{amount}} is due for week {{week}}.',
        locale: 'en',
        isActive: true,
      },
      superAdmin.id,
    );

    const first = await asSuper(
      request(app).post('/api/admin/control-center/reminders/settlement/run'),
    ).send({});
    expect(first.status).toBe(200);
    expect(first.body.sent).toBeGreaterThanOrEqual(1);
    expect(first.body.week_start).toBe(weekStartIST());

    const second = await asSuper(
      request(app).post('/api/admin/control-center/reminders/settlement/run'),
    ).send({});
    expect(second.status).toBe(200);
    expect(second.body.sent).toBe(0);
    expect(second.body.already).toBeGreaterThanOrEqual(1);

    const count = await client.query(
      "SELECT COUNT(*) AS n FROM notifications WHERE type = 'settlement_due'",
    );
    expect(Number(count.rows[0].n)).toBe(first.body.sent);
  });
});

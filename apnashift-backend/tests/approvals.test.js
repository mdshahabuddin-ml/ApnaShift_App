// Maker-checker approval workflow (Phase D): staging, review transitions
// (approve-applies-in-tx / reject / cancel), self-review + not-pending +
// outstanding guards, payout threshold split (POST /control-center/payouts),
// and list filters. Apply behaviour for commission_rules / driver_commission_
// profiles / admin_settings is gated on those tables existing (CI's PG never
// runs db/mssql/010+009); stage-time VALIDATION tests always run (pure zod).
// Run: npx vitest run tests/approvals.test.js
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
import { setSetting, getSetting } from '../src/services/settings.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let ruleReady = false;
let settingsReady = false;
let phoneSeq = 9894000000;
const nextPhone = () => String((phoneSeq += 1));

let maker; // super_admin who stages
let checker; // a DIFFERENT super_admin who reviews
let adminUser; // plain admin (reads only)
let userTok;
let userPhone;
let driverId;

const UUID0 = '00000000-0000-4000-8000-000000000000';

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
    .send({ name: 'AP User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'AP Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `AP${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
  return idRow.rows[0].id;
}

const authM = (req) => req.set('Authorization', `Bearer ${maker.token}`);
const authC = (req) => req.set('Authorization', `Bearer ${checker.token}`);

async function createBooking() {
  const res = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(res.status).toBe(201);
  return res.body.booking.id;
}

async function addPayment(bookingId, grossRs, commRs) {
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)`,
    [bookingId, u.rows[0].id, driverId, grossRs, grossRs - commRs, commRs],
  );
}

// Outstanding for this suite's single driver (no settlement => full commission).
async function seedOutstanding(grossRs = 1000, commRs = 150) {
  await addPayment(await createBooking(), grossRs, commRs);
}

function stageApprovalReq(body) {
  return authM(request(app).post('/api/admin/control-center/approvals')).send(body);
}

function reviewReq(approvalId, body) {
  return authC(
    request(app).post(`/api/admin/control-center/approvals/${approvalId}/review`),
  ).send(body);
}

function payoutReq(body) {
  return authM(request(app).post('/api/admin/control-center/payouts')).send(body);
}

function payoutStage(amountRs = 100, over = {}) {
  return {
    entity_type: 'payout',
    action: 'initiate',
    payload: { driver_id: driverId, amount_rs: amountRs, method: 'upi', ...over },
  };
}

async function paymentIdOfDriver() {
  const r = await client.query('SELECT id FROM payments WHERE driver_id = $1', [driverId]);
  return r.rows[0].id;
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

const itRule = (name, fn) =>
  it(name, async (ctx) => {
    if (!ruleReady) return ctx.skip();
    return fn(ctx);
  });

const itSetting = (name, fn) =>
  it(name, async (ctx) => {
    if (!settingsReady) return ctx.skip();
    return fn(ctx);
  });

describeDb('approvals (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    ruleReady =
      (await tableExists(client, 'commission_rules')) &&
      (await tableExists(client, 'driver_commission_profiles'));
    settingsReady = await tableExists(client, 'admin_settings');
  });

  afterAll(async () => {
    // Leave shared state clean for later suites (same precedent as
    // commission-rules.test.js): only what THIS suite stages/applies.
    if (ruleReady) {
      await client.query('DELETE FROM commission_rules');
      await client.query('DELETE FROM driver_commission_profiles');
    }
    if (settingsReady) {
      await client.query(
        `DELETE FROM admin_settings WHERE key = 'settlement.default_method'`,
      );
    }
    await client.query(
      `DELETE FROM audit_logs WHERE action IN
         ('approval.create', 'approval.approve', 'approval.reject',
          'approval.cancel', 'payout.initiate')`,
    );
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

  it('RBAC — anon 401, rider 403, plain admin reads but never writes', async () => {
    expect((await request(app).get('/api/admin/control-center/approvals')).status).toBe(401);
    expect(
      (await request(app).post('/api/admin/control-center/approvals').send(payoutStage()))
        .status,
    ).toBe(401);
    // rider
    const userReq = (r) => r.set('Authorization', `Bearer ${userTok}`);
    expect(
      (await userReq(request(app).get('/api/admin/control-center/approvals'))).status,
    ).toBe(403);
    expect((await userReq(stageApprovalReq(payoutStage()))).status).toBe(403);
    // plain admin: reads OK, writes 403
    const asAdmin = (await request(app)
      .get('/api/admin/control-center/approvals')
      .set('Authorization', `Bearer ${adminUser.token}`)).status;
    expect(asAdmin).toBe(200);
    expect(
      (await request(app)
        .post('/api/admin/control-center/approvals')
        .set('Authorization', `Bearer ${adminUser.token}`)
        .send(payoutStage())).status,
    ).toBe(403);
    expect(
      (await request(app)
        .post(`/api/admin/control-center/approvals/${UUID0}/review`)
        .set('Authorization', `Bearer ${adminUser.token}`)
        .send({ decision: 'approve' })).status,
    ).toBe(403);
    expect(
      (await request(app)
        .post('/api/admin/control-center/payouts')
        .set('Authorization', `Bearer ${adminUser.token}`)
        .send({ driver_id: driverId, amount_rs: 10, method: 'upi' })).status,
    ).toBe(403);
  });

  it('payout stage -> approve by OTHER super_admin applies payout atomically', async () => {
    await seedOutstanding(); // 150 owed
    const st = await stageApprovalReq(payoutStage(100));
    expect(st.status).toBe(201);
    const a = st.body.approval;
    expect(a.status).toBe('pending');
    expect(a.entity_type).toBe('payout');
    expect(a.amount_paise).toBe(10000);
    expect(a.amount_rs).toBe(100);
    expect(a.driver_id).toBe(driverId);
    expect(a.reviewed_by).toBeNull();

    const detail = await authM(
      request(app).get(`/api/admin/control-center/approvals/${a.id}`),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.approval.id).toBe(a.id);

    // Maker cannot review their own request (DB constraint + JS guard).
    const self = await authM(
      request(app).post(`/api/admin/control-center/approvals/${a.id}/review`),
    ).send({ decision: 'approve' });
    expect(self.status).toBe(409);
    expect(self.body.error).toBe('self_review');

    const ok = await reviewReq(a.id, { decision: 'approve', review_note: 'verified' });
    expect(ok.status).toBe(200);
    expect(ok.body.approval.status).toBe('applied');
    expect(ok.body.approval.reviewed_by).toBe(checker.id);
    expect(ok.body.result.payout_id).toBeTruthy();

    const pay = await client.query(
      `SELECT status, amount_paise, method, approval_id, initiated_by, reference_no
         FROM payout_transactions WHERE id = $1`,
      [ok.body.result.payout_id],
    );
    expect(pay.rowCount).toBe(1);
    const prow = pay.rows[0];
    expect(prow.status).toBe('approved');
    expect(Number(prow.amount_paise)).toBe(10000);
    expect(prow.method).toBe('upi');
    expect(prow.approval_id).toBe(a.id);
    expect(prow.initiated_by).toBe(maker.id);
    expect(prow.reference_no).toBeNull();

    const after = await client.query(
      'SELECT entity_id FROM settlement_approvals WHERE id = $1',
      [a.id],
    );
    expect(after.rows[0].entity_id).toBe(ok.body.result.payout_id);

    await waitForAudit('approval.create');
    await waitForAudit('approval.approve');
  });

  it('reject — note required, no payout row, re-review is 409', async () => {
    await seedOutstanding();
    const st = await stageApprovalReq(payoutStage(100));
    const a = st.body.approval;

    const noNote = await reviewReq(a.id, { decision: 'reject' });
    expect(noNote.status).toBe(400);

    const rj = await reviewReq(a.id, { decision: 'reject', review_note: 'too high this week' });
    expect(rj.status).toBe(200);
    expect(rj.body.approval.status).toBe('rejected');
    expect(rj.body.approval.reviewed_by).toBe(checker.id);
    expect(rj.body.approval.review_note).toBe('too high this week');

    const again = await reviewReq(a.id, { decision: 'approve' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('not_pending');

    const payouts = await client.query('SELECT COUNT(*) AS n FROM payout_transactions');
    expect(Number(payouts.rows[0].n)).toBe(0);
    await waitForAudit('approval.reject');
  });

  it('cancel — requester only, pending only', async () => {
    await seedOutstanding();
    const a1 = (await stageApprovalReq(payoutStage(100))).body.approval;
    const wrong = await authC(
      request(app).post(`/api/admin/control-center/approvals/${a1.id}/cancel`),
    );
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toBe('not_requester');

    const a2 = (await stageApprovalReq(payoutStage(50))).body.approval;
    const c = await authM(
      request(app).post(`/api/admin/control-center/approvals/${a2.id}/cancel`),
    );
    expect(c.status).toBe(200);
    expect(c.body.approval.status).toBe('cancelled');

    const again = await authM(
      request(app).post(`/api/admin/control-center/approvals/${a2.id}/cancel`),
    );
    expect(again.status).toBe(409);

    const unknown = await authM(
      request(app).post(`/api/admin/control-center/approvals/${UUID0}/cancel`),
    );
    expect(unknown.status).toBe(404);
    await waitForAudit('approval.cancel');
  });

  it('stage guards — exceeds outstanding, unknown driver/payment, envelope 400s', async () => {
    await seedOutstanding(); // 150 owed
    const over = await stageApprovalReq(payoutStage(500));
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('exceeds_outstanding');
    expect(over.body.outstanding_rs).toBe(150);

    const noDriver = await stageApprovalReq({
      entity_type: 'payout',
      action: 'initiate',
      payload: { driver_id: UUID0, amount_rs: 10, method: 'upi' },
    });
    expect(noDriver.status).toBe(404);
    expect(noDriver.body.error).toBe('driver_not_found');

    const noPayment = await stageApprovalReq({
      entity_type: 'payment_adjustment',
      action: 'create',
      payload: {
        payment_id: UUID0,
        commission_delta_paise: 100,
        earning_delta_paise: 0,
        reason: 'oops correction',
      },
    });
    expect(noPayment.status).toBe(404);
    expect(noPayment.body.error).toBe('payment_not_found');

    expect((await stageApprovalReq({ entity_type: 'grant', action: 'x', payload: {} })).status).toBe(400);
    const good = await stageApprovalReq(payoutStage(100, {}));
    expect(good.status).toBe(201);
    expect(good.body.approval.entity_type).toBe('payout');
    const badAction = await stageApprovalReq({
      entity_type: 'payout',
      action: 'delete',
      payload: { driver_id: driverId, amount_rs: 10, method: 'upi' },
    });
    expect(badAction.status).toBe(400);
    const noPayload = await authM(
      request(app).post('/api/admin/control-center/approvals'),
    ).send({ entity_type: 'payout', action: 'initiate' });
    expect(noPayload.status).toBe(400);
    const profileNoDriver = await stageApprovalReq({
      entity_type: 'commission_profile',
      action: 'set',
      payload: { commission_pct: null },
    });
    expect(profileNoDriver.status).toBe(400);
  });

  it('payment_adjustment — stage then approve writes the adjustment row', async () => {
    await seedOutstanding();
    const paymentId = await paymentIdOfDriver();
    const st = await stageApprovalReq({
      entity_type: 'payment_adjustment',
      action: 'create',
      payload: {
        payment_id: paymentId,
        commission_delta_paise: 500,
        earning_delta_paise: -200,
        reason: 'eta was wrong',
      },
    });
    expect(st.status).toBe(201);
    expect(st.body.approval.driver_id).toBe(driverId);
    expect(st.body.approval.amount_paise).toBeNull();

    const ok = await reviewReq(st.body.approval.id, { decision: 'approve' });
    expect(ok.status).toBe(200);
    expect(ok.body.result.adjustment_id).toBeTruthy();

    const row = await client.query(
      'SELECT commission_delta_paise, earning_delta_paise, reason, admin_id FROM payment_adjustments WHERE id = $1',
      [ok.body.result.adjustment_id],
    );
    expect(row.rowCount).toBe(1);
    expect(Number(row.rows[0].commission_delta_paise)).toBe(500);
    expect(Number(row.rows[0].earning_delta_paise)).toBe(-200);
    expect(row.rows[0].reason).toBe('eta was wrong');
    expect(row.rows[0].admin_id).toBe(checker.id); // checker applied it

    const zero = await stageApprovalReq({
      entity_type: 'payment_adjustment',
      action: 'create',
      payload: {
        payment_id: paymentId,
        commission_delta_paise: 0,
        earning_delta_paise: 0,
        reason: 'no change at all',
      },
    });
    expect(zero.status).toBe(400);
    const shortReason = await stageApprovalReq({
      entity_type: 'payment_adjustment',
      action: 'create',
      payload: {
        payment_id: paymentId,
        commission_delta_paise: 100,
        earning_delta_paise: 0,
        reason: 'x',
      },
    });
    expect(shortReason.status).toBe(400);
  });

  it('admin_setting staging — encode validates at STAGE time (always)', async () => {
    const bad = await stageApprovalReq({
      entity_type: 'admin_setting',
      action: 'set',
      payload: { key: 'settlement.auto_approve_threshold_paise', raw: 'lots' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('value_must_be_number');

    const unknownKey = await stageApprovalReq({
      entity_type: 'admin_setting',
      action: 'set',
      payload: { key: 'not.a.setting', raw: 'x' },
    });
    expect(unknownKey.status).toBe(400);
  });

  itSetting('admin_setting — approve applies value + history via setSettingTx', async () => {
    const st = await stageApprovalReq({
      entity_type: 'admin_setting',
      action: 'set',
      payload: { key: 'settlement.default_method', raw: 'bank_transfer' },
    });
    expect(st.status).toBe(201);

    const ok = await reviewReq(st.body.approval.id, { decision: 'approve' });
    expect(ok.status).toBe(200);
    expect(ok.body.approval.status).toBe('applied');
    expect(ok.body.result.key).toBe('settlement.default_method');

    expect(await getSetting('settlement.default_method')).toBe('bank_transfer');
    const row = await client.query(
      `SELECT updated_by FROM admin_settings WHERE key = 'settlement.default_method'`,
    );
    expect(row.rows[0].updated_by).toBe(checker.id);
    const hist = await client.query(
      `SELECT COUNT(*) AS n FROM admin_settings_history
        WHERE setting_key = 'settlement.default_method' AND new_value LIKE '%bank_transfer%'`,
    );
    expect(Number(hist.rows[0].n)).toBeGreaterThanOrEqual(1);
  });

  it('commission_rule staging — stage-time zod validation always runs', async () => {
    const badScope = await stageApprovalReq({
      entity_type: 'commission_rule',
      action: 'create',
      payload: { name: 'Bad', scope: 'global', commission_pct: 20 },
    });
    expect(badScope.status).toBe(400);
  });

  itRule('commission_rule — approve INSERTs the rule (creator = requester)', async () => {
    const st = await stageApprovalReq({
      entity_type: 'commission_rule',
      action: 'create',
      payload: { name: 'Checker rate', scope: 'platform', commission_pct: 22 },
    });
    expect(st.status).toBe(201);

    const ok = await reviewReq(st.body.approval.id, { decision: 'approve' });
    expect(ok.status).toBe(200);
    expect(ok.body.result.rule_id).toBeGreaterThan(0);

    const rule = await client.query(
      'SELECT name, commission_pct, created_by FROM commission_rules WHERE id = $1',
      [ok.body.result.rule_id],
    );
    expect(rule.rowCount).toBe(1);
    expect(rule.rows[0].name).toBe('Checker rate');
    expect(Number(rule.rows[0].commission_pct)).toBe(22);
    expect(rule.rows[0].created_by).toBe(maker.id); // maker staged it

    const ap = await client.query('SELECT entity_id FROM settlement_approvals WHERE id = $1', [
      st.body.approval.id,
    ]);
    expect(ap.rows[0].entity_id).toBe(String(ok.body.result.rule_id));
  });

  itRule('commission_profile — approve upserts the driver override', async () => {
    const st = await stageApprovalReq({
      entity_type: 'commission_profile',
      action: 'set',
      driver_id: driverId,
      payload: { commission_pct: 12, reason: 'pilot rate' },
    });
    expect(st.status).toBe(201);
    expect(st.body.approval.driver_id).toBe(driverId);

    const ok = await reviewReq(st.body.approval.id, { decision: 'approve' });
    expect(ok.status).toBe(200);
    expect(ok.body.result.driver_id).toBe(driverId);

    const prof = await client.query(
      'SELECT commission_pct, reason, updated_by FROM driver_commission_profiles WHERE driver_id = $1',
      [driverId],
    );
    expect(prof.rowCount).toBe(1);
    expect(Number(prof.rows[0].commission_pct)).toBe(12);
    expect(prof.rows[0].reason).toBe('pilot rate');
    expect(prof.rows[0].updated_by).toBe(maker.id);
  });

  it('list — filters by entity_type/status + pagination', async () => {
    await seedOutstanding(5000, 750); // 750 owed -> two payouts fit
    const paymentId = await paymentIdOfDriver();
    await stageApprovalReq(payoutStage(100));
    await stageApprovalReq(payoutStage(200));
    await stageApprovalReq({
      entity_type: 'payment_adjustment',
      action: 'create',
      payload: {
        payment_id: paymentId,
        commission_delta_paise: 300,
        earning_delta_paise: 0,
        reason: 'rounding fix',
      },
    });

    const list = (q = '') =>
      authM(request(app).get(`/api/admin/control-center/approvals${q}`));

    const all = await list();
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3);
    expect(all.body.items).toHaveLength(3);

    const payoutsOnly = await list('?entity_type=payout');
    expect(payoutsOnly.body.total).toBe(2);
    expect(payoutsOnly.body.items.every((i) => i.entity_type === 'payout')).toBe(true);

    const paged = await list('?limit=1&page=2');
    expect(paged.body.items).toHaveLength(1);
    expect(paged.body.total).toBe(3);
    expect(paged.body.page).toBe(2);

    const bad = await list('?status=weird');
    expect(bad.status).toBe(400);

    // Approve one payout -> applied filter shows exactly it.
    const first = (await list('?entity_type=payout')).body.items[0];
    const rv = await reviewReq(first.id, { decision: 'approve' });
    expect(rv.status).toBe(200);
    const applied = await list('?status=applied');
    expect(applied.body.total).toBe(1);
    expect(applied.body.items[0].id).toBe(first.id);
    const pending = await list('?status=pending');
    expect(pending.body.total).toBe(2);
  });

  it('POST /payouts — threshold 0 stages an approval (default policy)', async () => {
    await seedOutstanding(); // 150 owed
    const res = await payoutReq({ driver_id: driverId, amount_rs: 100, method: 'upi' });
    expect(res.status).toBe(201);
    expect(res.body.mode).toBe('approval');
    expect(res.body.threshold_paise).toBe(0);
    expect(res.body.approval.status).toBe('pending');
    expect(res.body.approval.entity_type).toBe('payout');
    expect(res.body.approval.amount_paise).toBe(10000);

    const payouts = await client.query('SELECT COUNT(*) AS n FROM payout_transactions');
    expect(Number(payouts.rows[0].n)).toBe(0); // staged only — nothing created yet

    const over = await payoutReq({ driver_id: driverId, amount_rs: 500, method: 'upi' });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe('exceeds_outstanding');
    expect(over.body.outstanding_rs).toBe(150);

    const noDriver = await payoutReq({ driver_id: UUID0, amount_rs: 10, method: 'upi' });
    expect(noDriver.status).toBe(404);
  });

  itSetting('POST /payouts — over threshold auto-creates a submitted payout', async () => {
    await seedOutstanding();
    await setSetting('settlement.auto_approve_threshold_paise', 50000, maker.id);
    const res = await payoutReq({ driver_id: driverId, amount_rs: 100, method: 'upi' });
    expect(res.status).toBe(201);
    expect(res.body.mode).toBe('auto');
    expect(res.body.threshold_paise).toBe(50000);
    expect(res.body.payout.status).toBe('submitted');
    expect(res.body.payout.amount_paise).toBe(10000);

    const approvals = await client.query(
      `SELECT COUNT(*) AS n FROM settlement_approvals WHERE entity_type = 'payout'`,
    );
    expect(Number(approvals.rows[0].n)).toBe(0); // auto path never stages

    const row = await client.query(
      'SELECT status, approval_id, initiated_by FROM payout_transactions WHERE id = $1',
      [res.body.payout.id],
    );
    expect(row.rows[0].status).toBe('submitted');
    expect(row.rows[0].approval_id).toBeNull();
    expect(row.rows[0].initiated_by).toBe(maker.id);
    await waitForAudit('payout.initiate');
  });
});

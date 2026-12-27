// Reconciliation control (Phase F): run creation (expected vs actual with
// tolerance + external lines), detail/journal reads, resolve/close lifecycle
// guards, list filters, and the payment_method filter. Table-backed tests
// skip when payment_reconciliation is absent (CI's PG never runs
// db/mssql/012) — RBAC, validation, and guarded empty reads run everywhere.
// Run: npx vitest run tests/reconciliation.test.js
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

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let reconReady = false;
let phoneSeq = 9896000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

let superUser;
let adminUser;
let userTok;
let userPhone;
let driverId;

const UUID0 = '00000000-0000-0000-0000-000000000000';
const UUID1 = '11111111-1111-1111-1111-111111111111';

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

const asSuper = (req) => req.set('Authorization', `Bearer ${superUser.token}`);
const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asUser = (req) => req.set('Authorization', `Bearer ${userTok}`);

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

// Statement periods are day-inclusive; +/-1 day keeps now() timestamps well
// inside the window regardless of when the suite runs.
function windowDays() {
  return {
    period_start: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    period_end: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
  };
}

const createBody = (over = {}) => ({ source: 'manual', ...windowDays(), rows: [], ...over });

function postRecon(body, req = asSuper) {
  return req(request(app).post('/api/admin/control-center/reconciliation')).send(body);
}

const itRecon = (name, fn) =>
  it(name, async (ctx) => {
    if (!reconReady) return ctx.skip();
    return fn(ctx);
  });

describeDb('reconciliation control (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    reconReady =
      (await tableExists(client, 'payment_reconciliation')) &&
      (await tableExists(client, 'reconciliation_items'));
  });

  afterAll(async () => {
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list})
           AND action IN ('reconciliation.create', 'reconciliation.close',
                           'reconciliation.resolve')`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    superUser = await makeAdmin(nextPhone(), 'super_admin');
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userPhone = nextPhone();
    userTok = await makeUserToken(userPhone);
    driverId = await makeDriver(nextPhone());
  });

  it('RBAC + validation 400s + guarded empty reads', async () => {
    // RBAC: create is super_admin; reads are admin.
    expect(
      (await request(app).post('/api/admin/control-center/reconciliation')).status,
    ).toBe(401);
    expect(
      (await asUser(request(app).post('/api/admin/control-center/reconciliation'))).status,
    ).toBe(403);
    expect((await asAdmin(request(app).post('/api/admin/control-center/reconciliation'))).status).toBe(403);
    expect((await request(app).get('/api/admin/control-center/reconciliation')).status).toBe(401);
    expect((await asUser(request(app).get('/api/admin/control-center/reconciliation'))).status).toBe(403);

    // Close/resolve are super_admin too (403 fires before any DB access).
    expect(
      (
        await asAdmin(
          request(app).post(`/api/admin/control-center/reconciliation/${UUID0}/close`),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await asAdmin(
          request(app).post(
            `/api/admin/control-center/reconciliation/${UUID0}/items/${UUID0}/resolve`,
          ),
        ).send({ notes: 'nope' })
      ).status,
    ).toBe(403);

    // Validation failures happen before any table is touched (portable).
    const badSource = await postRecon(createBody({ source: 'carrier_pigeon' }));
    expect(badSource.status).toBe(400);
    const noRows = await postRecon(createBody());
    expect(noRows.status).toBe(400);
    const flipped = await postRecon(
      createBody({
        period_start: '2026-11-09',
        period_end: '2026-11-01',
        rows: [{ reference: 'X', amount_rs: 1 }],
      }),
    );
    expect(flipped.status).toBe(400);
    expect(flipped.body.details).toBeTruthy();
    const noKey = await postRecon(createBody({ rows: [{ amount_rs: 10 }] }));
    expect(noKey.status).toBe(400);
    const tooTolerant = await postRecon(
      createBody({ tolerance_paise: 10000001, rows: [{ reference: 'X', amount_rs: 1 }] }),
    );
    expect(tooTolerant.status).toBe(400);

    // Empty reads work even when the MSSQL-only tables are absent (CI).
    const list = await asAdmin(request(app).get('/api/admin/control-center/reconciliation'));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(0);
    expect(list.body.items).toEqual([]);
    const badStatus = await asAdmin(
      request(app).get('/api/admin/control-center/reconciliation?status=nope'),
    );
    expect(badStatus.status).toBe(400);
    const detail404 = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${UUID1}`),
    );
    expect(detail404.status).toBe(404);
    const resolveBadId = await asSuper(
      request(app).post(
        `/api/admin/control-center/reconciliation/${UUID1}/items/not-a-uuid/resolve`,
      ),
    ).send({ notes: 'bad id' });
    expect(resolveBadId.status).toBe(404);
  });

  itRecon('create — exact match run: status matched, detail counts, journal', async () => {
    const pid1 = await seedPayment(1000, 150);
    const pid2 = await seedPayment(1000, 150);
    const pid3 = await seedPayment(1000, 150);
    const ok = await postRecon(
      createBody({
        rows: [
          { payment_id: pid1, amount_rs: 1000 },
          { payment_id: pid2, amount_rs: 1000 },
          { payment_id: pid3, amount_rs: 1000 },
        ],
      }),
    );
    expect(ok.status).toBe(201);
    expect(ok.body.run.status).toBe('matched');
    expect(ok.body.run.expected_paise).toBe(300000);
    expect(ok.body.run.actual_paise).toBe(300000);
    expect(ok.body.run.variance_paise).toBe(0);
    expect(ok.body.run.tolerance_paise).toBe(0); // registry default
    expect(ok.body.items_created).toBe(3);

    const detail = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${ok.body.run.id}`),
    );
    expect(detail.status).toBe(200);
    expect(detail.body.run.id).toBe(ok.body.run.id);
    expect(detail.body.item_counts).toEqual({ matched: 3 });

    const items = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${ok.body.run.id}/items`),
    );
    expect(items.status).toBe(200);
    expect(items.body.total).toBe(3);
    expect(items.body.items.every((i) => i.status === 'matched' && i.ref_type === 'payment')).toBe(
      true,
    );
    expect(items.body.items.every((i) => i.variance_paise === 0)).toBe(true);

    const onlyMatched = await asAdmin(
      request(app).get(
        `/api/admin/control-center/reconciliation/${ok.body.run.id}/items?status=matched`,
      ),
    );
    expect(onlyMatched.body.total).toBe(3);
    const unmatched = await asAdmin(
      request(app).get(
        `/api/admin/control-center/reconciliation/${ok.body.run.id}/items?status=unmatched`,
      ),
    );
    expect(unmatched.body.total).toBe(0);
  });

  itRecon('tolerance + discrepancy: external lines and missing payments', async () => {
    const pidA = await seedPayment(1000, 150);
    const pidB = await seedPayment(1000, 150);
    await seedPayment(1000, 150); // pidC — no statement row
    const ok = await postRecon(
      createBody({
        source: 'bank_statement',
        tolerance_paise: 10,
        rows: [
          { payment_id: pidA, amount_rs: 1000.04 }, // variance +4 <= 10
          { payment_id: pidB, amount_rs: 999.9 }, // variance -10 = boundary
          { reference: 'UPI-REF-777', amount_rs: 55 },
          { payment_id: UUID1, amount_rs: 42 }, // unknown -> external
        ],
      }),
    );
    expect(ok.status).toBe(201);
    expect(ok.body.run.status).toBe('discrepancy');
    expect(ok.body.run.expected_paise).toBe(300000);
    expect(ok.body.run.actual_paise).toBe(100004 + 99990 + 5500 + 4200);
    expect(ok.body.run.variance_paise).toBe(
      ok.body.run.actual_paise - ok.body.run.expected_paise,
    );
    expect(ok.body.run.tolerance_paise).toBe(10);
    expect(ok.body.items_created).toBe(5);

    const counts = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${ok.body.run.id}`),
    );
    expect(counts.body.item_counts).toEqual({
      matched: 2,
      missing_in_actual: 1,
      missing_in_expected: 2,
    });

    const items = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${ok.body.run.id}/items`),
    );
    const externals = items.body.items.filter((i) => i.ref_type === 'external');
    expect(externals).toHaveLength(2);
    expect(
      externals.some((i) => (i.ref_note ?? '').includes('not in period')),
    ).toBe(true);
    expect(externals.some((i) => i.ref_note === 'UPI-REF-777')).toBe(true);
    expect(externals.every((i) => i.expected_paise === 0)).toBe(true);
  });

  itRecon('resolve + close lifecycle: 409/404 guards and frozen run', async () => {
    const pid = await seedPayment(100, 15);
    const ok = await postRecon(
      createBody({
        rows: [
          { payment_id: pid, amount_rs: 100 }, // matched
          { reference: 'EXT-7', amount_rs: 7 }, // missing_in_expected
        ],
      }),
    );
    expect(ok.status).toBe(201);
    const runId = ok.body.run.id;
    const items = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${runId}/items`),
    );
    const matched = items.body.items.find((i) => i.status === 'matched');
    const external = items.body.items.find((i) => i.status === 'missing_in_expected');
    expect(matched).toBeTruthy();

    const resolveItem = (id, req = asSuper, notes = 'traced the UPI ref') =>
      req(
        request(app).post(
          `/api/admin/control-center/reconciliation/${runId}/items/${id}/resolve`,
        ),
      ).send({ notes });

    // Matching items are not resolvable; only discrepancies are.
    const onMatched = await resolveItem(matched.id);
    expect(onMatched.status).toBe(409);
    expect(onMatched.body.error).toBe('item_matched');

    const badItem = await resolveItem(UUID1);
    expect(badItem.status).toBe(404);
    const badRun = await asSuper(
      request(app).post(
        `/api/admin/control-center/reconciliation/${UUID1}/items/${UUID0}/resolve`,
      ),
    ).send({ notes: 'ghost run' });
    expect(badRun.status).toBe(404);

    const resolved = await resolveItem(external.id);
    expect(resolved.status).toBe(200);
    expect(resolved.body.item.status).toBe('resolved');
    expect(resolved.body.item.notes).toBe('traced the UPI ref');

    const again = await resolveItem(external.id);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_resolved');

    // Close freezes the run: resolve and re-close are 409, unknown is 404.
    const closeUnknown = await asSuper(
      request(app).post(`/api/admin/control-center/reconciliation/${UUID0}/close`),
    ).send({});
    expect(closeUnknown.status).toBe(404);

    const closed = await asSuper(
      request(app).post(`/api/admin/control-center/reconciliation/${runId}/close`),
    ).send({ notes: 'week signed off' });
    expect(closed.status).toBe(200);
    expect(closed.body.run.status).toBe('closed');
    expect(closed.body.run.closed_by).toBe(superUser.id);
    expect(closed.body.run.closed_at).toBeTruthy();
    expect(closed.body.run.notes).toBe('week signed off');

    const closeAgain = await asSuper(
      request(app).post(`/api/admin/control-center/reconciliation/${runId}/close`),
    ).send({});
    expect(closeAgain.status).toBe(409);
    expect(closeAgain.body.error).toBe('run_closed');

    const afterClose = await resolveItem(matched.id, asSuper, 'too late');
    expect(afterClose.status).toBe(409);
    expect(afterClose.body.error).toBe('run_closed');
  });

  itRecon('list filters + pagination (runs and items)', async () => {
    const pid = await seedPayment(1000, 150);
    const run1 = await postRecon(
      createBody({
        source: 'manual',
        rows: [{ payment_id: pid, amount_rs: 1000 }],
      }),
    );
    expect(run1.body.run.status).toBe('matched');
    const run2 = await postRecon(
      createBody({
        source: 'bank_statement',
        rows: [
          { reference: 'B1', amount_rs: 10 },
          { reference: 'B2', amount_rs: 20 },
          { reference: 'B3', amount_rs: 30 },
        ],
      }),
    );
    expect(run2.body.run.status).toBe('discrepancy');

    const all = await asAdmin(request(app).get('/api/admin/control-center/reconciliation'));
    expect(all.body.total).toBe(2);
    const bySource = await asAdmin(
      request(app).get('/api/admin/control-center/reconciliation?source=manual'),
    );
    expect(bySource.body.total).toBe(1);
    expect(bySource.body.items[0].source).toBe('manual');
    const byStatus = await asAdmin(
      request(app).get('/api/admin/control-center/reconciliation?status=discrepancy'),
    );
    expect(byStatus.body.total).toBe(1);
    const none = await asAdmin(
      request(app).get('/api/admin/control-center/reconciliation?source=upi_statement'),
    );
    expect(none.body.total).toBe(0);
    const paged = await asAdmin(
      request(app).get('/api/admin/control-center/reconciliation?limit=1&page=2'),
    );
    expect(paged.body.items).toHaveLength(1);
    expect(paged.body.total).toBe(2);

    const run2Items = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${run2.body.run.id}/items`),
    );
    // Runs are period-scoped: run2 also sees run1's payment as missing.
    expect(run2Items.body.total).toBe(4);
    const pagedItems = await asAdmin(
      request(app).get(
        `/api/admin/control-center/reconciliation/${run2.body.run.id}/items?limit=3&page=2`,
      ),
    );
    expect(pagedItems.body.items).toHaveLength(1);
    expect(pagedItems.body.total).toBe(4);
  });

  itRecon('payment_method filter scopes expected; cash row becomes external', async () => {
    const cashPid = await seedPayment(1000, 150, 'cash');
    const upiPid = await seedPayment(1000, 150, 'upi');
    const ok = await postRecon(
      createBody({
        source: 'upi_statement',
        payment_method: 'upi',
        rows: [
          { payment_id: upiPid, amount_rs: 1000 },
          { payment_id: cashPid, amount_rs: 33 }, // out of scope -> external
        ],
      }),
    );
    expect(ok.status).toBe(201);
    expect(ok.body.items_created).toBe(2);
    expect(ok.body.run.expected_paise).toBe(100000); // only the upi payment
    expect(ok.body.run.actual_paise).toBe(100000 + 3300);

    const items = await asAdmin(
      request(app).get(`/api/admin/control-center/reconciliation/${ok.body.run.id}/items`),
    );
    const withPayment = items.body.items.filter((i) => i.payment_id);
    expect(withPayment).toHaveLength(1);
    expect(withPayment[0].payment_id).toBe(upiPid);
    expect(withPayment[0].status).toBe('matched');
    // The cash payment is NOT reported missing — it is out of scope.
    const counts = items.body.items.reduce((acc, i) => {
      acc[i.status] = (acc[i.status] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts).toEqual({ matched: 1, missing_in_expected: 1 });
  });
});

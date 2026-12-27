// Commission rules engine: pure resolver ordering (runs EVERYWHERE, even
// CI's PG) + endpoints (RBAC/CRUD/validation/preview/profiles) + booking
// snapshot / estimate / delivery wiring. DB bodies skip when
// commission_rules is missing — CI's PG never runs db/mssql/010.
// Run: npx vitest run tests/commission-rules.test.js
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
import { pickRule, resolveCommission } from '../src/services/commissionRules.js';
import { resolveBookingCommissionPct } from '../src/services/payments.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let ready = false;
let settingsReady = false;

let phoneSeq = 9892000000;
const nextPhone = () => String((phoneSeq += 1));

const itRules = (name, fn) =>
  it(name, async (ctx) => {
    if (!ready) return ctx.skip();
    return fn(ctx);
  });

async function makeAdmin(phone, role) {
  const hash = await bcrypt.hash('admin-pass-123', 4);
  await client.query(
    'INSERT INTO admins (name, phone, password_hash, role) VALUES ($1, $2, $3, $4)',
    [role === 'super_admin' ? 'Super' : 'Staff', phone, hash, role],
  );
  const res = await request(app).post('/api/admin/login').send({ phone, password: 'admin-pass-123' });
  expect(res.status).toBe(200);
  return res.body.token;
}

async function makeUserToken(phone) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'CR User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'CR Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `CR${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  expect(res.body.token).toBeTruthy();
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
  return { id: idRow.rows[0].id, token: res.body.token };
}

function rulePayload(over = {}) {
  return { name: 'Monsoon rates', scope: 'platform', commission_pct: 18, ...over };
}

async function createRule(tok, payload) {
  return request(app)
    .post('/api/admin/commission-rules')
    .set('Authorization', `Bearer ${tok}`)
    .send(payload);
}

async function patchRule(tok, id, payload) {
  return request(app)
    .patch(`/api/admin/commission-rules/${id}`)
    .set('Authorization', `Bearer ${tok}`)
    .send(payload);
}

async function putProfile(tok, driverId, body) {
  return request(app)
    .put(`/api/admin/driver-commission-profiles/${driverId}`)
    .set('Authorization', `Bearer ${tok}`)
    .send(body);
}

async function resolveVia(tok, q = {}) {
  const res = await request(app)
    .get('/api/admin/commission-rules/resolve')
    .query(q)
    .set('Authorization', `Bearer ${tok}`);
  expect(res.status).toBe(200);
  return res.body;
}

// Legacy fallback expectation for one vehicle (pricing_rules reseed has no
// commission_percent column in truncateAll, so usually platform's 15).
async function legacyFor(vehicleDb) {
  const pr = await client.query(
    'SELECT commission_percent FROM pricing_rules WHERE vehicle_type = $1',
    [vehicleDb],
  );
  const pct = pr.rows[0]?.commission_percent;
  if (pct === null || pct === undefined) return { source: 'platform', commission_pct: 15 };
  return { source: 'pricing_rules', commission_pct: Number(pct) };
}

// ------------------------------------------------------------- pure (no DB)

describe('pickRule (pure resolver ordering)', () => {
  const at = new Date('2026-06-15T10:00:00.000Z');
  const base = {
    id: 1,
    name: 'r',
    scope: 'platform',
    vehicle_type: null,
    driver_id: null,
    commission_pct: 10,
    priority: 100,
    effective_from: new Date('2026-01-01T00:00:00.000Z'),
    effective_to: null,
    status: 'active',
  };
  const over = (o) => ({ ...base, ...o });

  it('specificity beats priority: driver > vehicle_type > platform', () => {
    const rows = [
      over({ id: 1, scope: 'platform', commission_pct: 10, priority: 1000 }),
      over({ id: 2, scope: 'vehicle_type', vehicle_type: 'Mini Truck', commission_pct: 20, priority: 1 }),
      over({ id: 3, scope: 'driver', driver_id: 'AAAA-1', commission_pct: 5, priority: 1 }),
    ];
    expect(pickRule(rows, { driverId: 'aaaa-1', vehicleTypeDb: 'Mini Truck', at }).commission_pct).toBe(5);
    expect(pickRule(rows, { driverId: null, vehicleTypeDb: 'Mini Truck', at }).commission_pct).toBe(20);
    expect(pickRule(rows, { driverId: null, vehicleTypeDb: 'Pickup', at }).commission_pct).toBe(10);
  });

  it('priority breaks ties inside one scope, then newest window, then id', () => {
    const rows = [
      over({ id: 1, priority: 100, commission_pct: 11 }),
      over({ id: 2, priority: 500, commission_pct: 22 }),
      over({ id: 3, priority: 500, commission_pct: 33, effective_from: new Date('2026-05-01T00:00:00.000Z') }),
    ];
    expect(pickRule(rows, { at }).commission_pct).toBe(33);
    const sameWindow = [over({ id: 7, commission_pct: 41 }), over({ id: 9, commission_pct: 42 })];
    expect(pickRule(sameWindow, { at }).commission_pct).toBe(42);
  });

  it('window + status filter rows out', () => {
    const future = over({ id: 1, commission_pct: 50, effective_from: new Date('2026-12-01T00:00:00.000Z') });
    const expired = over({ id: 2, commission_pct: 60, effective_to: new Date('2026-02-01T00:00:00.000Z') });
    const inactive = over({ id: 3, commission_pct: 70, status: 'inactive' });
    expect(pickRule([future, expired, inactive], { at })).toBeNull();
    expect(pickRule([future, expired, inactive, over({ id: 4, commission_pct: 12 })], { at }).commission_pct).toBe(12);
  });

  it('scope-mismatch rows never win', () => {
    const onlyDriver = over({ id: 1, scope: 'driver', driver_id: 'someone-else', commission_pct: 5 });
    expect(pickRule([onlyDriver], { at, vehicleTypeDb: 'Mini Truck' })).toBeNull();
    const onlyVehicle = over({ id: 2, scope: 'vehicle_type', vehicle_type: 'Pickup' });
    expect(pickRule([onlyVehicle], { at, vehicleTypeDb: 'Mini Truck' })).toBeNull();
  });
});

// ------------------------------------------------------------------ DB suite

describeDb('commission rules (DB)', () => {
  let superTok;
  let adminTok;
  let userTok;
  let driverA;
  let driverB;

  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    ready =
      (await tableExists(client, 'commission_rules')) &&
      (await tableExists(client, 'driver_commission_profiles'));
    settingsReady = ready && (await tableExists(client, 'admin_settings'));
  });

  afterAll(async () => {
    if (ready) {
      // Leave the shared test DB clean: suites that run AFTER this file and
      // do NOT truncate (pricing/idempotency/...) resolve commission too.
      await client.query('DELETE FROM commission_rules');
      await client.query('DELETE FROM driver_commission_profiles');
      await client.query(
        `DELETE FROM audit_logs WHERE action IN
           ('commission_rule.create', 'commission_rule.update',
            'commission_rule.delete', 'commission_profile.set')`,
      );
    }
    if (settingsReady) {
      await client.query(
        `DELETE FROM admin_settings WHERE key = 'commission.allow_driver_override'`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    if (!ready) return;
    await truncateAll(client);
    superTok = await makeAdmin(nextPhone(), 'super_admin');
    adminTok = await makeAdmin(nextPhone(), 'admin');
    userTok = await makeUserToken(nextPhone());
    driverA = await makeDriver(nextPhone());
    driverB = await makeDriver(nextPhone());
  });

  itRules('RBAC — anon 401, user 403, admin reads-only, super_admin writes', async () => {
    expect((await request(app).get('/api/admin/commission-rules')).status).toBe(401);
    expect(
      (await request(app).get('/api/admin/commission-rules/resolve?vehicle_type=pickup')).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/admin/commission-rules')
          .set('Authorization', `Bearer ${userTok}`)
      ).status,
    ).toBe(403);

    const adminGet = await request(app)
      .get('/api/admin/commission-rules')
      .set('Authorization', `Bearer ${adminTok}`);
    expect(adminGet.status).toBe(200);
    expect(adminGet.body).toMatchObject({ ok: true, items: [], total: 0, page: 1, limit: 20 });

    const adminWrite = await createRule(adminTok, rulePayload());
    expect(adminWrite.status).toBe(403);
    expect(
      (await putProfile(adminTok, driverA.id, { commission_pct: 9, reason: 'admin try' })).status,
    ).toBe(403);

    const superWrite = await createRule(superTok, rulePayload());
    expect(superWrite.status).toBe(201);
    expect(superWrite.body.rule).toMatchObject({
      scope: 'platform',
      commission_pct: 18,
      priority: 100,
      status: 'active',
    });
  });

  itRules('validation — scope consistency, pct/priority bounds, driver 404', async () => {
    const bad = [
      { ...rulePayload(), scope: 'platform', vehicle_type: 'pickup' },
      { ...rulePayload(), scope: 'platform', driver_id: driverA.id },
      { ...rulePayload(), scope: 'vehicle_type' },
      { ...rulePayload(), scope: 'driver' },
      { ...rulePayload(), commission_pct: 101 },
      { ...rulePayload(), commission_pct: 12.345 },
      { ...rulePayload(), priority: -1 },
      { ...rulePayload(), priority: 1001 },
      { ...rulePayload(), effective_from: 'not-a-date' },
      { ...rulePayload(), effective_from: '2026-06-01T00:00:00.000Z', effective_to: '2026-05-01T00:00:00.000Z' },
      { ...rulePayload(), name: 'x' },
    ];
    for (const payload of bad) {
      const res = await createRule(superTok, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(Array.isArray(res.body.details)).toBe(true);
    }
    // Valid shape, unknown driver -> 404 before the FK ever fires.
    const ghost = await createRule(
      superTok,
      rulePayload({ scope: 'driver', driver_id: '11111111-1111-1111-1111-111111111111' }),
    );
    expect(ghost.status).toBe(404);
    expect(ghost.body.error).toBe('driver_not_found');

    // Bad resolve query params -> 400.
    const badResolve = await request(app)
      .get('/api/admin/commission-rules/resolve?driver_id=nope')
      .set('Authorization', `Bearer ${adminTok}`);
    expect(badResolve.status).toBe(400);
    expect(badResolve.body.error).toBe('validation_failed');
  });

  itRules('resolve precedence — legacy < platform < vehicle < driver rule < profile < snapshot', async () => {
    // 1. No rules: legacy chain (pricing_rules -> platform setting).
    const legacy = await legacyFor('Mini Truck');
    const s0 = await resolveVia(adminTok, { vehicle_type: 'mini_truck' });
    expect(s0.source).toBe(legacy.source);
    expect(s0.commission_pct).toBe(legacy.commission_pct);
    expect(s0.rule).toBeNull();

    // 2. Platform rule beats legacy everywhere.
    expect((await createRule(superTok, rulePayload({ commission_pct: 10, name: 'Platform 10' }))).status).toBe(201);
    const s1 = await resolveVia(adminTok, { vehicle_type: 'pickup' });
    expect(s1).toMatchObject({ commission_pct: 10, source: 'rule' });

    // 3. Vehicle rule beats platform rule on ITS vehicle only.
    expect(
      (
        await createRule(
          superTok,
          rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_truck', commission_pct: 22, name: 'Truck surge' }),
        )
      ).status,
    ).toBe(201);
    const s2 = await resolveVia(adminTok, { vehicle_type: 'mini_truck' });
    expect(s2).toMatchObject({ commission_pct: 22, source: 'rule' });
    const s3 = await resolveVia(adminTok, { vehicle_type: 'pickup' });
    expect(s3).toMatchObject({ commission_pct: 10, source: 'rule' });

    // 4. Driver rule beats vehicle rule for THAT driver.
    expect(
      (
        await createRule(
          superTok,
          rulePayload({ scope: 'driver', driver_id: driverA.id, commission_pct: 7, name: 'Driver A deal' }),
        )
      ).status,
    ).toBe(201);
    const s4 = await resolveVia(adminTok, { driver_id: driverA.id, vehicle_type: 'mini_truck' });
    expect(s4).toMatchObject({ commission_pct: 7, source: 'rule' });
    const s5 = await resolveVia(adminTok, { driver_id: driverB.id, vehicle_type: 'mini_truck' });
    expect(s5).toMatchObject({ commission_pct: 22, source: 'rule' });

    // 5. Profile beats every rule.
    const prof = await putProfile(superTok, driverA.id, { commission_pct: 4, reason: 'VIP contracted rate' });
    expect(prof.status).toBe(200);
    expect(prof.body.profile).toMatchObject({ driver_id: driverA.id, commission_pct: 4, driver_name: 'CR Driver' });
    const s6 = await resolveVia(adminTok, { driver_id: driverA.id, vehicle_type: 'mini_truck' });
    expect(s6).toMatchObject({ commission_pct: 4, source: 'driver_profile' });

    // 6. Snapshot beats rules — but profile beats snapshot (delivery chain).
    const snapB = await resolveCommission({ driverId: driverB.id, vehicleTypeDb: 'Mini Truck', snapshot: 12.5 });
    expect(snapB).toMatchObject({ commission_pct: 12.5, source: 'snapshot' });
    const snapA = await resolveCommission({ driverId: driverA.id, vehicleTypeDb: 'Mini Truck', snapshot: 12.5 });
    expect(snapA).toMatchObject({ commission_pct: 4, source: 'driver_profile' });

    // Chain transparency: stages are reported in execution order and stop at
    // the first hit (no needless queries after the winner is known).
    expect(s6.chain.map((c) => c.stage)).toEqual(['driver_profile']);
    expect(s6.chain[0]).toMatchObject({ matched: true, commission_pct: 4 });
    expect(s5.chain.map((c) => c.stage)).toEqual(['driver_profile', 'snapshot', 'rule']);
    expect(s5.chain.find((c) => c.stage === 'driver_profile').matched).toBe(false);
    expect(s5.chain.find((c) => c.stage === 'rule')).toMatchObject({
      matched: true,
      rule_id: expect.any(Number),
      commission_pct: 22,
    });
  });

  itRules('delivery resolver — snapshot lock, driverId unlocks the profile', async () => {
    // Without driverId the chain is the old one (snapshot wins) — no caller
    // behaviour change for pre-profile deployments.
    expect(
      await resolveBookingCommissionPct({ snapshot: 12.5, vehicleDb: 'Mini Truck' }),
    ).toBe(12.5);
    expect(
      await resolveBookingCommissionPct({ snapshot: null, vehicleDb: 'Mini Truck' }),
    ).toBe((await legacyFor('Mini Truck')).commission_pct);
    // With driverId an explicit profile override applies at delivery.
    await putProfile(superTok, driverA.id, { commission_pct: 6, reason: 'negotiated' });
    expect(
      await resolveBookingCommissionPct({
        snapshot: 12.5,
        vehicleDb: 'Mini Truck',
        driverId: driverA.id,
      }),
    ).toBe(6);
    // driverId but no profile row -> snapshot lock holds.
    expect(
      await resolveBookingCommissionPct({
        snapshot: 12.5,
        vehicleDb: 'Mini Truck',
        driverId: driverB.id,
      }),
    ).toBe(12.5);
  });

  itRules('override switch off -> profile ignored, rule wins', async (ctx) => {
    if (!settingsReady) return ctx.skip();
    await createRule(
      superTok,
      rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_truck', commission_pct: 22, name: 'Truck surge' }),
    );
    await putProfile(superTok, driverA.id, { commission_pct: 4, reason: 'VIP rate' });
    const on = await resolveVia(adminTok, { driver_id: driverA.id, vehicle_type: 'mini_truck' });
    expect(on).toMatchObject({ commission_pct: 4, source: 'driver_profile' });

    await client.query(
      `INSERT INTO admin_settings (key, value, value_type, category, description)
       VALUES ('commission.allow_driver_override', 'false', 'boolean', 'commission', 'test override switch')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    );
    const off = await resolveVia(adminTok, { driver_id: driverA.id, vehicle_type: 'mini_truck' });
    expect(off).toMatchObject({ commission_pct: 22, source: 'rule' });
    expect(off.chain.find((c) => c.stage === 'driver_profile')).toMatchObject({
      matched: false,
      note: 'override_disabled',
    });
  });

  itRules('window + status filtering end-to-end', async () => {
    await createRule(
      superTok,
      rulePayload({ commission_pct: 40, effective_from: '2027-01-01T00:00:00.000Z', name: 'Future rule' }),
    );
    await createRule(
      superTok,
      rulePayload({
        commission_pct: 35,
        effective_from: '2026-01-01T00:00:00.000Z',
        effective_to: '2026-02-01T00:00:00.000Z',
        name: 'Closed window',
      }),
    );
    const soft = await createRule(superTok, rulePayload({ commission_pct: 30, name: 'Soft launch' }));
    expect(soft.status).toBe(201);
    expect((await patchRule(superTok, soft.body.rule.id, { status: 'inactive' })).status).toBe(200);

    const res = await resolveVia(adminTok, { vehicle_type: 'pickup' });
    expect(res.source).not.toBe('rule');
    expect(res.chain.find((c) => c.stage === 'rule').matched).toBe(false);
    expect(res.commission_pct).not.toBe(40);
    expect(res.commission_pct).not.toBe(35);
    expect(res.commission_pct).not.toBe(30);
  });

  itRules('CRUD — list filters + pagination, get, merged patch, delete + audit', async () => {
    const created = await createRule(
      superTok,
      rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_tractor', commission_pct: 9, priority: 250, name: 'Tractor rate' }),
    );
    expect(created.status).toBe(201);
    const rule = created.body.rule;
    expect(rule).toMatchObject({
      id: expect.any(Number),
      scope: 'vehicle_type',
      vehicle_type: 'mini_tractor',
      commission_pct: 9,
      priority: 250,
      status: 'active',
      created_by: expect.any(String),
    });
    expect(rule.effective_from).toBeTruthy();
    expect(rule.effective_to).toBeNull();

    // GET single + 404s (non-int id, missing id).
    const single = await request(app)
      .get(`/api/admin/commission-rules/${rule.id}`)
      .set('Authorization', `Bearer ${adminTok}`);
    expect(single.status).toBe(200);
    expect(single.body.rule.id).toBe(rule.id);
    expect(
      (await request(app).get('/api/admin/commission-rules/999999').set('Authorization', `Bearer ${adminTok}`))
        .status,
    ).toBe(404);
    expect(
      (await request(app).get('/api/admin/commission-rules/not-int').set('Authorization', `Bearer ${adminTok}`))
        .status,
    ).toBe(404);

    // List filters + pagination.
    await createRule(superTok, rulePayload({ commission_pct: 10, name: 'Platform 10' }));
    await createRule(superTok, rulePayload({ commission_pct: 11, name: 'Platform 11', priority: 500 }));
    const byScope = await request(app)
      .get('/api/admin/commission-rules')
      .query({ scope: 'vehicle_type' })
      .set('Authorization', `Bearer ${adminTok}`);
    expect(byScope.body).toMatchObject({ ok: true, total: 1, page: 1 });
    expect(byScope.body.items[0].id).toBe(rule.id);
    const paged = await request(app)
      .get('/api/admin/commission-rules')
      .query({ limit: 2 })
      .set('Authorization', `Bearer ${adminTok}`);
    expect(paged.body.total).toBe(3);
    expect(paged.body.items).toHaveLength(2);
    expect(paged.body.items[0].commission_pct).toBe(11); // priority DESC

    // PATCH merged update: plain field change keeps scope columns.
    const plain = await patchRule(superTok, rule.id, { commission_pct: 12, notes: 'raised' });
    expect(plain.status).toBe(200);
    expect(plain.body.rule).toMatchObject({
      scope: 'vehicle_type',
      vehicle_type: 'mini_tractor',
      commission_pct: 12,
      notes: 'raised',
    });

    // Scope flip TO platform clears vehicle_type (payload needn't repeat it).
    const flip = await patchRule(superTok, rule.id, { scope: 'platform' });
    expect(flip.status).toBe(200);
    expect(flip.body.rule).toMatchObject({ scope: 'platform', vehicle_type: null, driver_id: null });

    // Scope flip BACK without the now-required vehicle_type -> merged 400.
    const flipBad = await patchRule(superTok, rule.id, { scope: 'vehicle_type' });
    expect(flipBad.status).toBe(400);
    expect(flipBad.body.error).toBe('validation_failed');
    // With the field it passes (API snake_case in, stored/returned round-trip).
    const flipOk = await patchRule(superTok, rule.id, { scope: 'vehicle_type', vehicle_type: 'pickup' });
    expect(flipOk.status).toBe(200);
    expect(flipOk.body.rule).toMatchObject({ scope: 'vehicle_type', vehicle_type: 'pickup' });

    // RBAC on delete: plain admin 403, super deletes, gone after + audit row.
    expect(
      (await request(app).delete(`/api/admin/commission-rules/${rule.id}`).set('Authorization', `Bearer ${adminTok}`))
        .status,
    ).toBe(403);
    const del = await request(app)
      .delete(`/api/admin/commission-rules/${rule.id}`)
      .set('Authorization', `Bearer ${superTok}`);
    expect(del.status).toBe(200);
    expect(del.body.rule.id).toBe(rule.id);
    expect(
      (await request(app).get(`/api/admin/commission-rules/${rule.id}`).set('Authorization', `Bearer ${superTok}`))
        .status,
    ).toBe(404);
    const audit = await client.query(
      `SELECT details FROM audit_logs WHERE action = 'commission_rule.delete' ORDER BY id DESC`,
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    // details is JSONB on pg (object) and NVARCHAR(MAX) JSON on mssql (string).
    const details = typeof audit.rows[0].details === 'string'
      ? JSON.parse(audit.rows[0].details)
      : audit.rows[0].details;
    expect(details.before.commission_pct).toBe(12);
  });

  itRules('preview — before/after chain + would_change', async () => {
    // Candidate beats the legacy chain -> would_change.
    const first = await request(app)
      .post('/api/admin/commission-rules/preview')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ rule: rulePayload({ commission_pct: 25 }), vehicle_type: 'mini_truck' });
    expect(first.status).toBe(200);
    expect(first.body.before.source).not.toBe('rule');
    expect(first.body.after).toMatchObject({ commission_pct: 25, source: 'rule' });
    expect(first.body.after.rule).toMatchObject({ id: null, commission_pct: 25, scope: 'platform' });
    expect(first.body.would_change).toBe(true);
    expect(first.body.context).toMatchObject({ driver_id: null, vehicle_type: 'mini_truck' });

    // Same pct as live -> no change reported.
    const same = await request(app)
      .post('/api/admin/commission-rules/preview')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        rule: rulePayload({ commission_pct: first.body.before.commission_pct }),
        vehicle_type: 'mini_truck',
      });
    expect(same.status).toBe(200);
    expect(same.body.would_change).toBe(false);

    // Profile sits ABOVE rules — a candidate cannot change it.
    await putProfile(superTok, driverA.id, { commission_pct: 4, reason: 'VIP rate' });
    const blocked = await request(app)
      .post('/api/admin/commission-rules/preview')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        rule: rulePayload({ scope: 'driver', driver_id: driverA.id, commission_pct: 2 }),
        vehicle_type: 'mini_truck',
      });
    expect(blocked.status).toBe(200);
    expect(blocked.body.after).toMatchObject({ commission_pct: 4, source: 'driver_profile' });
    expect(blocked.body.would_change).toBe(false);

    // Future-dated candidate is ineligible -> preview falls back to live.
    const futureCand = await request(app)
      .post('/api/admin/commission-rules/preview')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        rule: rulePayload({ commission_pct: 99, effective_from: '2027-01-01T00:00:00.000Z' }),
        vehicle_type: 'mini_truck',
      });
    expect(futureCand.status).toBe(200);
    expect(futureCand.body.would_change).toBe(false);
  });

  itRules('driver profiles — upsert, reason required, clear, list/get, 404', async () => {
    const set = await putProfile(superTok, driverA.id, { commission_pct: 11, reason: 'Contracted rate' });
    expect(set.status).toBe(200);
    expect(set.body.profile).toMatchObject({
      driver_id: driverA.id,
      commission_pct: 11,
      reason: 'Contracted rate',
      driver_name: 'CR Driver',
      driver_phone: expect.stringContaining('9892'),
    });

    // Validation: pct needs a reason; bounds apply; bad uuid -> 404.
    expect((await putProfile(superTok, driverA.id, { commission_pct: 12 })).status).toBe(400);
    expect((await putProfile(superTok, driverA.id, { commission_pct: 150, reason: 'too high' })).status).toBe(400);
    expect(
      (await putProfile(superTok, '11111111-1111-1111-1111-111111111111', { commission_pct: 5, reason: 'ghost' }))
        .status,
    ).toBe(404);

    // Upsert overwrites the same row (list stays at 1 for this driver).
    const reup = await putProfile(superTok, driverA.id, { commission_pct: 8, reason: 'renegotiated' });
    expect(reup.status).toBe(200);
    expect(reup.body.profile).toMatchObject({ commission_pct: 8, reason: 'renegotiated' });

    const list = await request(app)
      .get('/api/admin/driver-commission-profiles')
      .set('Authorization', `Bearer ${adminTok}`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0]).toMatchObject({ driver_id: driverA.id, commission_pct: 8 });

    // Clear (null) needs no reason, row stays (explicitly cleared).
    const clear = await putProfile(superTok, driverA.id, { commission_pct: null });
    expect(clear.status).toBe(200);
    expect(clear.body.profile.commission_pct).toBeNull();
    const one = await request(app)
      .get(`/api/admin/driver-commission-profiles/${driverA.id}`)
      .set('Authorization', `Bearer ${adminTok}`);
    expect(one.status).toBe(200);
    expect(one.body.profile).toMatchObject({ driver_id: driverA.id, commission_pct: null });

    // No row yet -> profile null; unknown driver -> 404.
    const fresh = await request(app)
      .get(`/api/admin/driver-commission-profiles/${driverB.id}`)
      .set('Authorization', `Bearer ${adminTok}`);
    expect(fresh.status).toBe(200);
    expect(fresh.body.profile).toBeNull();
    expect(
      (await request(app).get('/api/admin/driver-commission-profiles/11111111-1111-1111-1111-111111111111').set('Authorization', `Bearer ${adminTok}`))
        .status,
    ).toBe(404);
  });

  itRules('booking creation snapshots the winning rule; later changes never rewrite it', async () => {
    await createRule(
      superTok,
      rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_truck', commission_pct: 21, name: 'Snapshot rate' }),
    );
    const bookingPayload = {
      pickup: { address: '1 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
      drop: { address: '2 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
      vehicle_type: 'mini_truck',
      helper_needed: false,
      item_description: 'crate',
    };
    const b1 = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${userTok}`)
      .send(bookingPayload);
    expect(b1.status).toBe(201);
    expect(b1.body.booking.commission_percent).toBe(21);

    // A stronger rule (higher priority) lands -> FUTURE bookings use it...
    await createRule(
      superTok,
      rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_truck', commission_pct: 33, priority: 900, name: 'Priority surge' }),
    );
    const b2 = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${userTok}`)
      .send(bookingPayload);
    expect(b2.status).toBe(201);
    expect(b2.body.booking.commission_percent).toBe(33);
    // ...while the OLD booking keeps its creation-time snapshot.
    const old = await client.query(
      'SELECT commission_percent FROM bookings WHERE id = $1',
      [b1.body.booking.id],
    );
    expect(Number(old.rows[0].commission_percent)).toBe(21);
  });

  itRules('driver estimates — null snapshot falls to rule, profile beats both', async () => {
    await createRule(
      superTok,
      rulePayload({ scope: 'vehicle_type', vehicle_type: 'mini_truck', commission_pct: 19, name: 'Estimate rate' }),
    );
    const b = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${userTok}`)
      .send({
        pickup: { address: '1 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
        drop: { address: '2 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
        vehicle_type: 'mini_truck',
        helper_needed: false,
        item_description: 'box',
      });
    expect(b.status).toBe(201);
    // Simulate a pre-014 row (NULL snapshot) — estimate must resolve the rule.
    await client.query('UPDATE bookings SET commission_percent = NULL WHERE id = $1', [
      b.body.booking.id,
    ]);

    const avail1 = await request(app)
      .get('/api/driver/bookings/available')
      .set('Authorization', `Bearer ${driverA.token}`);
    expect(avail1.status).toBe(200);
    expect(avail1.body.bookings).toHaveLength(1);
    expect(avail1.body.bookings[0].estimate).toMatchObject({ commission_pct: 19, estimated: true });

    // Explicit profile override wins in the estimate view too.
    await putProfile(superTok, driverA.id, { commission_pct: 5, reason: 'estimate check' });
    const avail2 = await request(app)
      .get('/api/driver/bookings/available')
      .set('Authorization', `Bearer ${driverA.token}`);
    expect(avail2.status).toBe(200);
    expect(avail2.body.bookings[0].estimate.commission_pct).toBe(5);
  });
});

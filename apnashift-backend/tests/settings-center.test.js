// Settings center (Phase G): registry-backed reads (list/single/history),
// super-admin direct writes with in-tx history + audit, and encodeSetting
// validation 400s (validated BEFORE any table access, so they run even on
// CI's PG where admin_settings is absent). Write round-trip tests skip when
// the table is missing (db/mssql/009 never runs there).
// Run: npx vitest run tests/settings-center.test.js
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
import { SETTING_DEFS } from '../src/services/settings.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let settingsReady = false;
let phoneSeq = 9897000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

let superUser;
let adminUser;
let userTok;

const asSuper = (req) => req.set('Authorization', `Bearer ${superUser.token}`);
const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asUser = (req) => req.set('Authorization', `Bearer ${userTok}`);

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

const putSetting = (key, value, req = asSuper) =>
  req(request(app).put(`/api/admin/control-center/settings/${key}`)).send({ value });

const getSetting = (q = '') =>
  asAdmin(request(app).get(`/api/admin/control-center/settings${q}`));

const itSettings = (name, fn) =>
  it(name, async (ctx) => {
    if (!settingsReady) return ctx.skip();
    return fn(ctx);
  });

describeDb('settings center (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    settingsReady = await tableExists(client, 'admin_settings');
  });

  afterAll(async () => {
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list}) AND action = 'setting.update'`,
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    superUser = await makeAdmin(nextPhone(), 'super_admin');
    adminUser = await makeAdmin(nextPhone(), 'admin');
    userTok = await (async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ name: 'AJ User', phone: nextPhone(), password: 'password123' });
      expect(res.status).toBe(201);
      return res.body.token;
    })();
  });

  it('RBAC, list shape, unknown keys, and value validation 400s', async () => {
    // RBAC: reads = admin, writes = super_admin.
    expect((await request(app).get('/api/admin/control-center/settings')).status).toBe(401);
    expect((await asUser(request(app).get('/api/admin/control-center/settings'))).status).toBe(403);
    expect((await request(app).put('/api/admin/control-center/settings/settlement.default_method')).status).toBe(401);
    expect((await asUser(putSetting('settlement.default_method', 'upi'))).status).toBe(403);
    expect((await asAdmin(putSetting('settlement.default_method', 'upi'))).status).toBe(403);
    expect(
      (await request(app).get('/api/admin/control-center/settings/reconciliation.tolerance_paise/history'))
        .status,
    ).toBe(401);

    // List: registry shape with defaults (overrides impossible after truncate
    // locally; on CI the guarded read falls back to the same registry state).
    const list = await getSetting();
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(Object.keys(SETTING_DEFS).length);
    expect(list.body.items.map((s) => s.key).sort()).toEqual(
      Object.keys(SETTING_DEFS).sort(),
    );
    const byKey = Object.fromEntries(list.body.items.map((s) => [s.key, s]));
    expect(byKey['settlement.auto_approve_threshold_paise'].value).toBe(0);
    expect(byKey['settlement.default_method'].value).toBe('upi');
    expect(byKey['commission.allow_driver_override'].value).toBe(true);
    expect(byKey['reconciliation.tolerance_paise'].value).toBe(0);
    expect(byKey['adjustment.require_approval_above_paise'].value).toBe(0);
    expect(byKey['notifications.settlement_reminder_enabled'].value).toBe(false);
    expect(list.body.items.every((s) => s.overridden === false)).toBe(true);
    expect(list.body.items.every((s) => s.type && s.category && s.description)).toBe(true);

    // Category filter is registry-side: unknown category -> [] not 400.
    const settlement = await getSetting('?category=settlement');
    expect(settlement.body.total).toBe(2);
    const commission = await getSetting('?category=commission');
    expect(commission.body.total).toBe(1);
    const bogus = await getSetting('?category=nope');
    expect(bogus.status).toBe(200);
    expect(bogus.body.total).toBe(0);

    // Single setting + unknown key 404.
    const single = await getSetting('/reconciliation.tolerance_paise');
    expect(single.status).toBe(200);
    expect(single.body.setting.value).toBe(0);
    expect(single.body.setting.type).toBe('number');
    const unknown = await getSetting('/not.a.setting');
    expect(unknown.status).toBe(404);

    // History: empty after truncate (guarded on CI), unknown key 404.
    const hist = await asAdmin(
      request(app).get('/api/admin/control-center/settings/reconciliation.tolerance_paise/history'),
    );
    expect(hist.status).toBe(200);
    expect(hist.body.items).toEqual([]);
    const badHist = await asAdmin(
      request(app).get('/api/admin/control-center/settings/nope.history'),
    );
    expect(badHist.status).toBe(404);

    // encodeSetting gates (validated before touching admin_settings).
    const cases = [
      ['not.a.setting', 'x', 'unknown_setting'],
      ['settlement.auto_approve_threshold_paise', 'abc', 'value_must_be_number'],
      ['settlement.auto_approve_threshold_paise', -1, 'value_below_min'],
      ['settlement.auto_approve_threshold_paise', 100000001, 'value_above_max'],
      ['settlement.default_method', 'horse', 'value_not_allowed'],
      ['commission.allow_driver_override', 'yes', 'value_must_be_boolean'],
    ];
    for (const [key, value, error] of cases) {
      const res = await putSetting(key, value);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    }
    const missing = await asSuper(
      request(app).put('/api/admin/control-center/settings/settlement.default_method'),
    ).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('value_required');
  });

  itSettings('PUT round-trip: override, history chain, in-tx audit', async () => {
    const put = await putSetting('settlement.auto_approve_threshold_paise', 5000);
    expect(put.status).toBe(200);
    expect(put.body.setting.value).toBe(5000);
    expect(put.body.setting.overridden).toBe(true);
    expect(put.body.setting.updated_by).toBe(superUser.id);

    const single = await getSetting('/settlement.auto_approve_threshold_paise');
    expect(single.body.setting.value).toBe(5000);
    expect(single.body.setting.overridden).toBe(true);

    const list = await getSetting();
    const threshold = list.body.items.find((s) => s.key === 'settlement.auto_approve_threshold_paise');
    expect(threshold.value).toBe(5000);
    // Unrelated keys keep their defaults.
    expect(
      list.body.items.find((s) => s.key === 'settlement.default_method').value,
    ).toBe('upi');

    const hist = await asAdmin(
      request(app).get(
        '/api/admin/control-center/settings/settlement.auto_approve_threshold_paise/history',
      ),
    );
    expect(hist.body.total).toBe(1);
    expect(hist.body.items[0].old_value).toBeNull();
    expect(hist.body.items[0].new_value).toBe(5000);
    expect(hist.body.items[0].changed_by).toBe(superUser.id);

    // Second change: history chains old -> new, newest first.
    const put2 = await putSetting('settlement.auto_approve_threshold_paise', 7000);
    expect(put2.body.setting.value).toBe(7000);
    const hist2 = await asAdmin(
      request(app).get(
        '/api/admin/control-center/settings/settlement.auto_approve_threshold_paise/history',
      ),
    );
    expect(hist2.body.total).toBe(2);
    expect(hist2.body.items[0].old_value).toBe(5000);
    expect(hist2.body.items[0].new_value).toBe(7000);

    // Boolean round-trip through JSON-encoded storage.
    const boolPut = await putSetting('commission.allow_driver_override', false);
    expect(boolPut.body.setting.value).toBe(false);
    expect(boolPut.body.setting.overridden).toBe(true);

    // setSettingTx writes the audit row inside the same transaction — by the
    // time the response returns, both writes are committed.
    const audit = await client.query(
      `SELECT COUNT(*) AS n FROM audit_logs
        WHERE admin_id = $1 AND action = 'setting.update'`,
      [superUser.id],
    );
    expect(Number(audit.rows[0].n)).toBe(3);
  });
});

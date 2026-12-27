// Notification templates (Phase K): list/single reads (admin), super-admin
// upsert on (key, locale) with audit, {{var}} preview rendering, and the
// schema/path-key validation 400s. The table (db/mssql/013) is MSSQL-only —
// write/read round-trips skip when it is absent (CI's PG), while RBAC,
// validation, empty-list degradation, and preview run everywhere.
// Run: npx vitest run tests/notification-templates.test.js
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

let templatesReady = false;
let phoneSeq = 9900000000;
const nextPhone = () => String((phoneSeq += 1));
const adminIds = [];

let superUser;
let adminUser;
let userTok;

const asSuper = (req) => req.set('Authorization', `Bearer ${superUser.token}`);
const asAdmin = (req) => req.set('Authorization', `Bearer ${adminUser.token}`);
const asUser = (req) => req.set('Authorization', `Bearer ${userTok}`);

const BASE = '/api/admin/control-center/notification-templates';
const putTpl = (key, body, req = asSuper) =>
  req(request(app).put(`${BASE}/${key}`)).send(body);
const getTpl = (q = '') => asAdmin(request(app).get(`${BASE}${q}`));
const preview = (body, req = asAdmin) =>
  req(request(app).post(`${BASE}/preview`)).send(body);

const itTemplates = (name, fn) =>
  it(name, async (ctx) => {
    if (!templatesReady) return ctx.skip();
    return fn(ctx);
  });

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

// logAuditSafe is fire-and-forget at the route level — poll like the
// adjustments suite does instead of racing the INSERT.
async function waitForAudit(action, adminId) {
  for (let i = 0; i < 40; i += 1) {
    const r = await client.query(
      'SELECT COUNT(*) AS n FROM audit_logs WHERE action = $1 AND admin_id = $2',
      [action, adminId],
    );
    if (Number(r.rows[0].n) > 0) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  throw new Error(`audit ${action} not written`);
}

describeDb('notification templates (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    templatesReady = await tableExists(client, 'notification_templates');
  });

  afterAll(async () => {
    if (adminIds.length > 0) {
      const list = adminIds.map((id) => `'${id}'`).join(', ');
      await client.query(
        `DELETE FROM audit_logs WHERE admin_id IN (${list}) AND action = 'template.update'`,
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
        .send({ name: 'NT User', phone: nextPhone(), password: 'password123' });
      expect(res.status).toBe(201);
      return res.body.token;
    })();
  });

  it('RBAC, empty list degradation, single 404, preview render, and validation 400s', async () => {
    // RBAC: reads = admin, writes = super_admin, preview = admin.
    expect((await request(app).get(BASE)).status).toBe(401);
    expect((await asUser(request(app).get(BASE))).status).toBe(403);
    expect((await request(app).get(`${BASE}/payout.completed`)).status).toBe(401);
    expect((await request(app).put(`${BASE}/payout.completed`)).status).toBe(401);
    expect(
      (await asUser(putTpl('payout.completed', { body: 'x y' }))).status,
    ).toBe(403);
    expect(
      (await asAdmin(putTpl('payout.completed', { body: 'x y' }))).status,
    ).toBe(403);
    expect((await request(app).post(`${BASE}/preview`)).status).toBe(401);
    expect((await asUser(preview({ body: 'x y' }))).status).toBe(403);

    // List: truncated locally (table exists, no rows) and guarded-empty on
    // CI's PG — both engines answer the same shape.
    const list = await getTpl();
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);
    expect(list.body.total).toBe(0);
    const filtered = await getTpl('?channel=push&locale=en&active=true');
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(0);

    // Single: unknown key (and, where the table is absent, every key) -> 404.
    const single = await getTpl('/payout.completed');
    expect(single.status).toBe(404);
    expect(single.body.error).toBe('not_found');
    const badLocale = await getTpl('/payout.completed?locale=fr');
    expect(badLocale.status).toBe(400);

    // Preview: pure render — substitutions applied, unknown tokens kept,
    // null title stays null.
    const pv = await preview({
      title: 'Payout sent',
      body: 'Hi {{ driver_name }}, Rs {{amount}} (ref {{reference}}) / {{nope}}.',
      vars: { driver_name: 'Ravi', amount: 250, reference: 'UPI-1' },
    });
    expect(pv.status).toBe(200);
    expect(pv.body.title).toBe('Payout sent');
    expect(pv.body.body).toBe('Hi Ravi, Rs 250 (ref UPI-1) / {{nope}}.');
    const pvNull = await preview({ body: 'no vars here' });
    expect(pvNull.status).toBe(200);
    expect(pvNull.body.title).toBeNull();

    // Preview validation: short body / missing body / non-scalar var.
    expect((await preview({ body: 'x' })).status).toBe(400);
    expect((await preview({})).status).toBe(400);
    expect((await preview({ body: 'ok body', vars: { a: { b: 1 } } })).status).toBe(400);

    // PUT validation: path key gate first, then body schema (zod issues land
    // in details[]; the envelope error is always validation_failed).
    const badKey = await asSuper(
      request(app).put(`${BASE}/Bad Key!`),
    ).send({ body: 'valid body' });
    expect(badKey.status).toBe(400);
    expect(badKey.body.error).toBe('invalid_template_key');
    const shortKey = await asSuper(request(app).put(`${BASE}/a`)).send({
      body: 'valid body',
    });
    expect(shortKey.status).toBe(400);
    expect(shortKey.body.error).toBe('invalid_template_key');

    const cases = [
      [{ body: 'valid body', channel: 'carrier_pigeon' }, 'channel'],
      [{ body: 'valid body', locale: 'fr' }, 'locale'],
      [{ body: 'x' }, 'body'],
      [{}, 'body'],
      [{ body: 'y'.repeat(2001) }, 'body'],
      [{ body: 'valid body', is_active: 'yes' }, 'is_active'],
    ];
    for (const [payload, field] of cases) {
      const res = await putTpl('payout.completed', payload);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(res.body.details.some((d) => d.field === field)).toBe(true);
    }
  });

  itTemplates('PUT upsert round-trip: create, update, single GET, filters, audit', async () => {
    // Create.
    const create = await putTpl('payout.completed', {
      channel: 'push',
      title: 'Payout sent',
      body: 'Hi {{driver_name}}, Rs {{amount}} sent (ref {{reference}}).',
      locale: 'en',
      is_active: true,
    });
    expect(create.status).toBe(200);
    const t = create.body.template;
    expect(t.key).toBe('payout.completed');
    expect(t.channel).toBe('push');
    expect(t.locale).toBe('en');
    expect(t.is_active).toBe(true);
    expect(t.updated_by).toBe(superUser.id);
    expect(t.id).toBeGreaterThan(0);
    expect(t.created_at).toBeTruthy();
    expect(t.updated_at).toBeTruthy();

    // Read back: single + list.
    const single = await getTpl('/payout.completed');
    expect(single.status).toBe(200);
    expect(single.body.template.body).toBe(t.body);
    const list = await getTpl();
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].key).toBe('payout.completed');

    // Update the SAME (key, locale) — upsert, not a second row.
    const update = await putTpl('payout.completed', {
      channel: 'sms',
      title: 'Payout sent (SMS)',
      body: 'Updated body for {{driver_name}}.',
      locale: 'en',
      is_active: false,
    });
    expect(update.status).toBe(200);
    expect(update.body.template.id).toBe(t.id);
    expect(update.body.template.channel).toBe('sms');
    expect(update.body.template.is_active).toBe(false);
    expect(update.body.template.updated_by).toBe(superUser.id);

    const list2 = await getTpl();
    expect(list2.body.total).toBe(1);
    const after = await getTpl('/payout.completed');
    expect(after.body.template.body).toBe('Updated body for {{driver_name}}.');
    expect(after.body.template.title).toBe('Payout sent (SMS)');

    // Filters.
    const activeYes = await getTpl('?active=true');
    expect(activeYes.body.total).toBe(0);
    const activeNo = await getTpl('?active=false');
    expect(activeNo.body.total).toBe(1);
    const byChannel = await getTpl('?channel=push');
    expect(byChannel.body.total).toBe(0);
    const bySms = await getTpl('?channel=sms');
    expect(bySms.body.total).toBe(1);
    const byHi = await getTpl('?locale=hi');
    expect(byHi.body.total).toBe(0);
    const byKey = await getTpl('?key=payout.completed');
    expect(byKey.body.total).toBe(1);
    const byOtherKey = await getTpl('?key=settlement.due');
    expect(byOtherKey.body.total).toBe(0);

    // Audit: one template.update row per successful PUT (fire-and-forget —
    // poll for it like the adjustments suite).
    await waitForAudit('template.update', superUser.id);
    const audit = await client.query(
      `SELECT COUNT(*) AS n FROM audit_logs
        WHERE admin_id = $1 AND action = 'template.update'`,
      [superUser.id],
    );
    expect(Number(audit.rows[0].n)).toBe(2);
  });

  itTemplates('locale rows are independent; list orders by key then locale', async () => {
    // Same key, two locales — the unique (key, locale) pair allows both.
    expect(
      (await putTpl('settlement.due', { body: 'EN body {{amount}}.', locale: 'en' })).status,
    ).toBe(200);
    expect(
      (await putTpl('settlement.due', { body: 'HI body {{amount}}.', locale: 'hi' })).status,
    ).toBe(200);
    expect(
      (await putTpl('adjustment.applied', { body: 'Adjust {{payment_id}}.', locale: 'en' }))
        .status,
    ).toBe(200);

    const list = await getTpl();
    expect(list.body.total).toBe(3);
    // ORDER BY key, locale: adjustment.applied/en < settlement.due/en < settlement.due/hi.
    expect(
      list.body.items.map((x) => `${x.key}:${x.locale}`),
    ).toEqual(['adjustment.applied:en', 'settlement.due:en', 'settlement.due:hi']);

    // Single GET is per-locale.
    const en = await getTpl('/settlement.due');
    expect(en.body.template.body).toBe('EN body {{amount}}.');
    const hi = await getTpl('/settlement.due?locale=hi');
    expect(hi.body.template.body).toBe('HI body {{amount}}.');
    const missingLocale = await getTpl('/adjustment.applied?locale=hi');
    expect(missingLocale.status).toBe(404);

    // Channel defaults to 'push' when omitted.
    expect(list.body.items.every((x) => x.channel === 'push')).toBe(true);
  });
});

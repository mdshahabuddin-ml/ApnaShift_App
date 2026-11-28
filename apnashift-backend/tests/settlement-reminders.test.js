// Phase L: settlement reminder sender — consumes the Phase B master switch
// (notifications.settlement_reminder_enabled) and the Phase K template
// (settlement.due). RBAC/validation/disabled-path run everywhere; dispatch
// is gated on admin_settings + notification_templates (MSSQL-only tables,
// absent on CI's PG) via runtime ctx.skip().
// Run: npx vitest run tests/settlement-reminders.test.js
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
import { upsertTemplate } from '../src/services/notificationTemplates.js';
import { weekStartIST } from '../src/services/settlements.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let settingsReady = false;
let templatesReady = false;
let phoneSeq = 9901000000;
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

const TEMPLATE_BODY = 'Hi {{driver_name}}, Rs {{amount}} is due for week {{week}}.';

// Runtime gate: settingsReady/templatesReady are only known after beforeAll,
// so the skip decision happens inside the test (same as templates suite).
function withDispatch(fn) {
  return async (ctx) => {
    if (!settingsReady || !templatesReady) return ctx.skip();
    return fn(ctx);
  };
}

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
    .send({ name: 'LR User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'Remind Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `LR${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
  return idRow.rows[0].id;
}

async function createBooking() {
  const res = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${userTok}`)
    .send(bookingPayload);
  expect(res.status).toBe(201);
  return res.body.booking.id;
}

// Direct payment row (cash, pending, unallocated): commission 150 Rs with no
// settlement leaves the driver owing exactly 150 Rs (15000 paise).
async function addPayment(bookingId, grossRs, commRs) {
  const u = await client.query('SELECT id FROM users WHERE phone = $1', [userPhone]);
  await client.query(
    `INSERT INTO payments (booking_id, user_id, driver_id, gross_amount, payment_method,
                           payment_status, driver_earning, platform_commission, commission_pct)
     VALUES ($1, $2, $3, $4, 'cash', 'pending', $5, $6, 15)`,
    [bookingId, u.rows[0].id, driverId, grossRs, grossRs - commRs, commRs],
  );
}

const run = (body = {}, token = superAdmin.token) => {
  const req = request(app).post(
    '/api/admin/control-center/reminders/settlement/run',
  );
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send(body);
};

async function enableSwitch() {
  await setSetting('notifications.settlement_reminder_enabled', true, superAdmin.id);
}

async function putTemplate(isActive = true) {
  await upsertTemplate(
    {
      key: 'settlement.due',
      channel: 'push',
      title: 'Settlement due',
      body: TEMPLATE_BODY,
      locale: 'en',
      isActive,
    },
    superAdmin.id,
  );
}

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
  throw new Error(`audit row for ${action} never arrived`);
}

async function reminderCount() {
  const r = await client.query(
    `SELECT COUNT(*) AS n FROM notifications WHERE type = 'settlement_due'`,
  );
  return Number(r.rows[0].n);
}

describeDb('settlement reminders (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    settingsReady = await tableExists(client, 'admin_settings');
    templatesReady = await tableExists(client, 'notification_templates');
  });

  afterAll(async () => {
    // Leave shared-config state clean: only the keys/actions THIS suite uses.
    await client.query(
      `DELETE FROM admin_settings WHERE key = 'notifications.settlement_reminder_enabled'`,
    );
    await client.query(`DELETE FROM audit_logs WHERE action = 'reminder.run'`);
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

  it('RBAC — anon 401, rider 403, staff admin 403 (super_only), super 200', async () => {
    expect((await run({}, null)).status).toBe(401);
    expect((await run({}, userTok)).status).toBe(403);
    expect((await run({}, adminUser.token)).status).toBe(403);
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('validation — non-boolean dry_run is 400 with field details', async () => {
    const res = await run({ dry_run: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
    expect(res.body.details?.[0]?.field).toBe('dry_run');
  });

  it('switch off (default) — skipped setting_off, no rows written', async () => {
    const res = await run();
    expect(res.status).toBe(200);
    expect(res.body.skipped).toBe('setting_off');
    expect(res.body.sent).toBe(0);
    expect(await reminderCount()).toBe(0);
  });

  it(
    'dispatch — one rendered reminder per outstanding driver + audit',
    withDispatch(async () => {
      await enableSwitch();
      await putTemplate(true);
      await addPayment(await createBooking(), 1000, 150);

      const res = await run();
      expect(res.status).toBe(200);
      expect(res.body.sent).toBe(1);
      expect(res.body.already).toBe(0);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].outstanding_rs).toBe(150);
      expect(res.body.week_start).toBe(weekStartIST());

      // The booking fixture also writes its own booking_* rows — assert only
      // on reminder rows (type filter matches reminderCount()).
      const rows = await client.query(
        `SELECT type, recipient_role, booking_id, title, body FROM notifications
          WHERE type = 'settlement_due'`,
      );
      expect(rows.rowCount).toBe(1);
      const row = rows.rows[0];
      expect(row.type).toBe('settlement_due');
      expect(row.recipient_role).toBe('driver');
      expect(row.booking_id == null).toBe(true);
      expect(row.body).toContain('Remind Driver');
      expect(row.body).toContain('150');
      expect(row.body).toContain(weekStartIST());

      await waitForAudit('reminder.run', superAdmin.id);
    }),
  );

  it(
    'same-week rerun dedupes — second call reports already, row count stable',
    withDispatch(async () => {
      await enableSwitch();
      await putTemplate(true);
      await addPayment(await createBooking(), 1000, 150);

      expect((await run()).body.sent).toBe(1);
      const second = await run();
      expect(second.body.sent).toBe(0);
      expect(second.body.already).toBe(1);
      expect(await reminderCount()).toBe(1);
    }),
  );

  it(
    'dry_run — reports would-be sends without writing',
    withDispatch(async () => {
      await enableSwitch();
      await putTemplate(true);
      await addPayment(await createBooking(), 1000, 150);

      const res = await run({ dry_run: true });
      expect(res.status).toBe(200);
      expect(res.body.dry_run).toBe(true);
      expect(res.body.sent).toBe(0);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].title).toBe('Settlement due');
      expect(await reminderCount()).toBe(0);
    }),
  );

  it(
    'inactive template — skipped template_disabled, no rows',
    withDispatch(async () => {
      await enableSwitch();
      await putTemplate(false);
      await addPayment(await createBooking(), 1000, 150);

      const res = await run();
      expect(res.body.skipped).toBe('template_disabled');
      expect(await reminderCount()).toBe(0);
    }),
  );

  it(
    'missing template — skipped no_template (truncate wipes migration seeds)',
    withDispatch(async () => {
      await enableSwitch();
      await addPayment(await createBooking(), 1000, 150);

      const res = await run();
      expect(res.body.skipped).toBe('no_template');
      expect(await reminderCount()).toBe(0);
    }),
  );

  it(
    'driver with zero outstanding is not reminded',
    withDispatch(async () => {
      await enableSwitch();
      await putTemplate(true);
      // Booking exists but no payment row => perDriverOutstanding skips them.
      await createBooking();

      const res = await run();
      expect(res.status).toBe(200);
      expect(res.body.sent).toBe(0);
      expect(res.body.items).toHaveLength(0);
      expect(await reminderCount()).toBe(0);
    }),
  );
});

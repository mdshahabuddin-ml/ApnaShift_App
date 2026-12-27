// System monitoring dashboard: error catalog, activity log, alerts.
// Unit tests (pure helpers) + DB integration through the real app.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from './helpers/db.js';
import {
  classifyError,
  normalizePath,
  entityFromPath,
  entityIdFromPath,
  scrub,
  alertForError,
  fingerprintOf,
  countSecurityHit,
  resetSecurityCounters,
  recordError,
  raiseAlert,
  monitoringIdle,
  SECURITY_THRESHOLDS,
} from '../src/services/monitoring.js';
import { checkStaleBookings, checkServer, tickerConfig } from '../src/services/monitoringTicker.js';
import { subscribeAdminBookings } from '../src/services/tracking.js';

const ID = '2f1c4b7e-1111-4a2b-9c3d-123456789abc';

describe('monitoring helpers (unit)', () => {
  it('normalizePath collapses ids and drops the query string', () => {
    expect(normalizePath(`/api/bookings/${ID}/cancel?x=1`)).toBe('/api/bookings/:id/cancel');
    expect(normalizePath('/api/admin/drivers/42')).toBe('/api/admin/drivers/:n');
  });
  it('entity + entity id from the path', () => {
    expect(entityFromPath(`/api/admin/drivers/${ID}/verify`)).toBe('drivers');
    expect(entityFromPath('/api/bookings')).toBe('bookings');
    expect(entityIdFromPath(`/api/bookings/${ID.toUpperCase()}/cancel`)).toBe(ID);
  });
  it('scrub removes phone numbers and emails', () => {
    expect(scrub('dup key (9876543210) for a@b.com')).toBe('dup key ([num]) for [email]');
  });
  it('classifies DB, payment, booking, security, validation errors', () => {
    const dbErr = Object.assign(new Error('Failed to connect'), { name: 'ConnectionError', code: 'ESOCKET' });
    expect(classifyError({ err: dbErr, status: 500, path: '/api/bookings' })).toMatchObject({
      category: 'database', severity: 'critical', code: 'ESOCKET',
    });
    expect(classifyError({ err: new Error('x'), status: 500, path: '/api/admin/settlements' })).toMatchObject({
      category: 'payment', severity: 'critical',
    });
    expect(classifyError({ err: new Error('x'), status: 500, path: '/api/driver/bookings/1/status' })).toMatchObject({
      category: 'booking', severity: 'error',
    });
    expect(classifyError({ status: 401, path: '/api/auth/login', bodyError: 'invalid_credentials' })).toMatchObject({
      category: 'security', severity: 'warning', code: 'invalid_credentials',
    });
    expect(classifyError({ status: 400, path: '/api/bookings', bodyError: 'validation_failed' })).toMatchObject({
      category: 'validation', severity: 'info',
    });
  });
  it('only 5xx raise alerts, typed by category', () => {
    expect(alertForError({ httpStatus: 404, category: 'client', code: 'not_found' })).toBeNull();
    expect(alertForError({ httpStatus: 500, category: 'database', code: 'ESOCKET', message: 'm' })).toMatchObject({
      type: 'database', severity: 'critical', dedupeKey: 'database:ESOCKET',
    });
    expect(alertForError({ httpStatus: 500, category: 'server', code: 'TypeError', message: 'm' }).type).toBe('server');
  });
  it('fingerprint = code + method + normalized route', () => {
    expect(fingerprintOf({ code: 'not_found', method: 'get', path: `/api/bookings/${ID}` })).toBe(
      'not_found|GET /api/bookings/:id',
    );
  });
  it('security sliding window counts per kind + ip', () => {
    resetSecurityCounters();
    const t = 1_000_000;
    for (let i = 1; i <= 3; i += 1) expect(countSecurityHit('login_failed', '1.2.3.4', t + i)).toBe(i);
    expect(countSecurityHit('login_failed', '5.6.7.8', t)).toBe(1);
    expect(countSecurityHit('login_failed', '1.2.3.4', t + 6 * 60 * 1000)).toBe(1); // window expired
  });
});

// ----------------------------------------------------------------- DB tests
const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let phoneSeq = 9895000000;
const nextPhone = () => String((phoneSeq += 1));

async function adminToken(role = 'admin') {
  const phone = nextPhone();
  const hash = await bcrypt.hash('admin-pass-123', 4);
  await client.query(
    'INSERT INTO admins (name, phone, password_hash, role) VALUES ($1, $2, $3, $4)',
    ['Mon Admin', phone, hash, role],
  );
  const res = await request(app).post('/api/admin/login').send({ phone, password: 'admin-pass-123' });
  expect(res.status).toBe(200);
  return { token: res.body.token, id: res.body.user.id };
}

async function registerUser() {
  const phone = nextPhone();
  const res = await request(app).post('/api/auth/register').send({ name: 'Mon User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return { phone, token: res.body.token, id: res.body.user.id };
}

const asTok = (req, tok) => req.set('Authorization', `Bearer ${tok}`);

describeDb('monitoring dashboard (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
  });
  afterAll(async () => {
    await monitoringIdle();
    await client.end();
  });
  beforeEach(async () => {
    await truncateAll(client);
    resetSecurityCounters();
  });

  it('admin-only: 401 without token, 403 for customers, 200 for admins', async () => {
    expect((await request(app).get('/api/admin/monitoring/summary')).status).toBe(401);
    const u = await registerUser();
    expect((await asTok(request(app).get('/api/admin/monitoring/errors'), u.token)).status).toBe(403);
    const a = await adminToken();
    const s = await asTok(request(app).get('/api/admin/monitoring/summary'), a.token);
    expect(s.status).toBe(200);
    expect(s.body.alerts.open_by_type).toHaveProperty('security');
  });

  it('error catalog: repeated errors aggregate into one row with a count', async () => {
    const u = await registerUser();
    for (let i = 0; i < 3; i += 1) {
      const r = await asTok(request(app).post('/api/bookings'), u.token).send({ vehicle_type: 'bus' });
      expect(r.status).toBe(400);
    }
    await monitoringIdle();
    const a = await adminToken();
    const res = await asTok(request(app).get('/api/admin/monitoring/errors?category=validation'), a.token);
    expect(res.status).toBe(200);
    const row = res.body.errors.find((e) => e.code === 'validation_failed' && e.last_path === '/api/bookings');
    expect(row).toMatchObject({ count: 3, severity: 'info', status: 'open', http_status: 400, last_method: 'POST' });
    expect(row.first_seen).toBeTruthy();
    expect(row.last_seen).toBeTruthy();
  });

  it('unknown URLs collapse into a single catalog row', async () => {
    await request(app).get('/api/nope-1');
    await request(app).get('/api/nope-2/x');
    await monitoringIdle();
    const r = await client.query(
      "SELECT occurrences FROM error_catalog WHERE code = 'not_found' AND last_path = '/api/(unmatched)'",
    );
    expect(r.rowCount).toBe(1);
    expect(Number(r.rows[0].occurrences)).toBe(2);
  });

  it('5xx DB error -> critical catalog row + Database alert; admins notified live; resolve + recurrence reopens', async () => {
    const events = [];
    const fakeRes = { write: (chunk) => events.push(String(chunk)) };
    const leave = subscribeAdminBookings(fakeRes);
    try {
      const dbErr = Object.assign(new Error('Failed to connect to db:14330'), { name: 'ConnectionError', code: 'ESOCKET' });
      await recordError({ err: dbErr, status: 500, method: 'GET', path: '/api/bookings' });
      await recordError({ err: dbErr, status: 500, method: 'GET', path: '/api/bookings' });
      await monitoringIdle();
    } finally {
      leave();
    }
    const a = await adminToken();
    const errs = await asTok(request(app).get('/api/admin/monitoring/errors?severity=critical'), a.token);
    const row = errs.body.errors.find((e) => e.code === 'ESOCKET');
    expect(row).toMatchObject({ category: 'database', count: 2 });

    const alerts = await asTok(request(app).get('/api/admin/monitoring/alerts?type=database'), a.token);
    expect(alerts.body.alerts).toHaveLength(1); // deduped, not one per error
    expect(alerts.body.alerts[0]).toMatchObject({ severity: 'critical', status: 'open', occurrences: 2 });
    // Exactly one live notification for the new incident.
    expect(events.filter((e) => e.startsWith('event: system_alert'))).toHaveLength(1);

    // Resolve the catalog entry; a recurrence re-opens it.
    const patched = await asTok(request(app).patch(`/api/admin/monitoring/errors/${row.id}`), a.token)
      .send({ status: 'resolved', notes: 'DB restarted' });
    expect(patched.body.error_entry).toMatchObject({ status: 'resolved', notes: 'DB restarted' });
    await recordError({ err: Object.assign(new Error('again'), { code: 'ESOCKET', name: 'ConnectionError' }), status: 500, method: 'GET', path: '/api/bookings' });
    await monitoringIdle();
    const again = await client.query('SELECT status, occurrences FROM error_catalog WHERE id = $1', [row.id]);
    expect(again.rows[0].status).toBe('open');
    expect(Number(again.rows[0].occurrences)).toBe(3);
  });

  it('activity log: who/what/when/IP, searchable and filterable', async () => {
    const u = await registerUser();
    const login = await request(app).post('/api/auth/login').send({ phone: u.phone, password: 'password123' });
    expect(login.status).toBe(200);
    const bk = await asTok(request(app).post('/api/bookings'), u.token).send({
      pickup: { address: '12 MG Road, Indore', lat: 0, lng: 0 },
      drop: { address: '45 AB Road, Indore', lat: 0, lng: 1 },
      vehicle_type: 'mini_truck',
      item_description: '2 bed + almari',
    });
    expect(bk.status).toBe(201);
    const bid = bk.body.booking.id;
    expect((await asTok(request(app).patch(`/api/bookings/${bid}/cancel`), u.token).send({ reason: 'changed_plan' })).status).toBe(200);
    await monitoringIdle();

    const a = await adminToken();
    const all = await asTok(request(app).get(`/api/admin/monitoring/activity?actor_id=${u.id}`), a.token);
    expect(all.status).toBe(200);
    const actions = all.body.activity.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['login', 'POST /api/bookings', 'PATCH /api/bookings/:id/cancel']));
    const cancel = all.body.activity.find((r) => r.action.endsWith('/cancel'));
    expect(cancel).toMatchObject({ actor_type: 'user', entity: 'bookings', entity_id: bid, status_code: 200 });
    expect(cancel.ip).toBeTruthy();
    expect(cancel.created_at).toBeTruthy();

    const search = await asTok(request(app).get('/api/admin/monitoring/activity?q=cancel'), a.token);
    expect(search.body.activity.every((r) => /cancel/i.test(r.action))).toBe(true);
    expect(search.body.total).toBeGreaterThanOrEqual(1);
    const admins = await asTok(request(app).get('/api/admin/monitoring/activity?actor_type=admin'), a.token);
    expect(admins.body.activity.every((r) => r.actor_type === 'admin')).toBe(true);
    const future = await asTok(
      request(app).get(`/api/admin/monitoring/activity?from=${new Date(Date.now() + 3600000).toISOString()}`),
      a.token,
    );
    expect(future.body.total).toBe(0);
    // Bad filter -> 400 with details.
    const bad = await asTok(request(app).get('/api/admin/monitoring/activity?from=yesterday'), a.token);
    expect(bad.status).toBe(400);
  });

  it('alerts: manual raise, dedupe, acknowledge -> resolve lifecycle, 409 after resolve', async () => {
    const a = await adminToken();
    const body = { type: 'payment', severity: 'warning', title: 'Gateway latency high' };
    const first = await asTok(request(app).post('/api/admin/monitoring/alerts'), a.token).send(body);
    expect(first.status).toBe(201);
    const second = await asTok(request(app).post('/api/admin/monitoring/alerts'), a.token).send({ ...body, severity: 'critical' });
    expect(second.status).toBe(200);
    expect(second.body.alert).toMatchObject({ id: first.body.alert.id, occurrences: 2, severity: 'critical' });

    const id = first.body.alert.id;
    const ack = await asTok(request(app).patch(`/api/admin/monitoring/alerts/${id}`), a.token).send({ status: 'acknowledged' });
    expect(ack.body.alert).toMatchObject({ status: 'acknowledged', acknowledged_by: a.id });
    const res = await asTok(request(app).patch(`/api/admin/monitoring/alerts/${id}`), a.token).send({ status: 'resolved' });
    expect(res.body.alert.status).toBe('resolved');
    expect(res.body.alert.resolved_at).toBeTruthy();
    const late = await asTok(request(app).patch(`/api/admin/monitoring/alerts/${id}`), a.token).send({ status: 'acknowledged' });
    expect(late.status).toBe(409);

    // After resolution the same incident opens a NEW alert.
    const reopened = await asTok(request(app).post('/api/admin/monitoring/alerts'), a.token).send(body);
    expect(reopened.status).toBe(201);
    expect(reopened.body.alert.id).not.toBe(id);

    const filtered = await asTok(request(app).get('/api/admin/monitoring/alerts?type=payment&status=open'), a.token);
    expect(filtered.body.alerts).toHaveLength(1);
    expect((await asTok(request(app).post('/api/admin/monitoring/alerts'), a.token).send({ type: 'weather', title: 'x' })).status).toBe(400);
  });

  it('security: repeated failed logins from one IP raise one Security alert', async () => {
    const u = await registerUser();
    for (let i = 0; i < SECURITY_THRESHOLDS.login_failed + 2; i += 1) {
      const r = await request(app).post('/api/auth/login').send({ phone: u.phone, password: 'wrong-password-x' });
      expect([401, 429]).toContain(r.status);
    }
    await monitoringIdle();
    const r = await client.query("SELECT type, severity, title FROM system_alerts WHERE type = 'security'");
    expect(r.rowCount).toBeGreaterThanOrEqual(1);
    expect(r.rows.some((x) => /failed logins|Rate limit/.test(x.title))).toBe(true);
  });

  it('health checks: stale pending booking -> Booking alert; high memory -> Server alert', async () => {
    const u = await registerUser();
    const bk = await asTok(request(app).post('/api/bookings'), u.token).send({
      pickup: { address: '12 MG Road, Indore', lat: 0, lng: 0 },
      drop: { address: '45 AB Road, Indore', lat: 0, lng: 1 },
      vehicle_type: 'mini_truck',
      item_description: '2 bed + almari',
    });
    expect(bk.status).toBe(201);
    const cfg = { ...tickerConfig({}), stalePendingMinutes: 30, rssAlertMb: 10 };
    // Evaluate "an hour from now" so the fresh booking counts as stale.
    expect(await checkStaleBookings(cfg, Date.now() + 3600000)).toBe(1);
    await checkServer(cfg, 50 * 1048576);
    const r = await client.query('SELECT type, title FROM system_alerts ORDER BY type');
    expect(r.rows.map((x) => x.type)).toEqual(expect.arrayContaining(['booking', 'server']));
  });

  it('raiseAlert never throws for valid input and returns the stored alert', async () => {
    const out = await raiseAlert({ type: 'server', title: 'Disk almost full', dedupeKey: 'server:disk' });
    expect(out.isNew).toBe(true);
    expect(out.alert).toMatchObject({ type: 'server', status: 'open', occurrences: 1 });
  });
});

// Pricing engine v3 — API + persistence (DB).
// Quote endpoints, admin-configured rates taking effect, breakdown stored
// with the booking, Zod 400s, and legacy estimate-price parity.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from './helpers/db.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = hasTestDb ? makeTestClient() : null;

let phoneSeq = 9896000000;
const nextPhone = () => String((phoneSeq += 1));

const PAYLOAD = {
  pickup: { lat: 0, lng: 0 },
  drop: { lat: 0, lng: 1 },
  vehicle_type: 'mini_truck',
};

async function tableExists(name) {
  const r = await client.query(
    "SELECT 1 AS x FROM information_schema.tables WHERE table_name = $1",
    [name],
  );
  return r.rowCount > 0;
}

async function superToken() {
  const phone = nextPhone();
  const hash = await bcrypt.hash('admin-pass-123', 4);
  await client.query(
    "INSERT INTO admins (name, phone, password_hash, role) VALUES ('Super', $1, $2, 'super_admin')",
    [phone, hash],
  );
  const res = await request(app).post('/api/admin/login').send({ phone, password: 'admin-pass-123' });
  expect(res.status).toBe(200);
  return res.body.token;
}

async function userToken() {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Price User', phone: nextPhone(), password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token;
}

describeDb('pricing API (DB)', () => {
  let settingsReady = false;

  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    settingsReady = await tableExists('admin_settings');
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await truncateAll(client);
  });

  it('POST /api/pricing/quote returns an itemized breakdown that sums to the total', async () => {
    const res = await request(app).post('/api/pricing/quote').send({ ...PAYLOAD, helper_count: 2, item_count: 8 });
    expect(res.status).toBe(200);
    const b = res.body.breakdown;
    expect(b.currency).toBe('INR');
    expect(b.helper_charge.count).toBe(2);
    expect(b.other_charges).toHaveLength(5);
    expect(b.subtotal + b.tax.amount).toBeCloseTo(b.total, 2);
    expect(res.body.total).toBe(b.total);
  });

  it('estimate-price keeps legacy fields and matches /api/pricing/quote', async () => {
    const a = await request(app).post('/api/bookings/estimate-price').send(PAYLOAD);
    const q = await request(app).post('/api/pricing/quote').send(PAYLOAD);
    expect(a.status).toBe(200);
    for (const k of ['base_fare', 'distance_fare', 'helper_charge', 'total', 'estimate_min', 'estimate_max']) {
      expect(a.body).toHaveProperty(k);
    }
    expect(a.body.total).toBe(q.body.total);
    expect(a.body.breakdown).toEqual(q.body.breakdown);
  });

  it('validation: bad extras -> 400 with field details', async () => {
    const res = await request(app)
      .post('/api/pricing/quote')
      .send({ ...PAYLOAD, helper_count: -1, pickup_floor: 'two', waiting_minutes: 9999 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
    const fields = res.body.details.map((d) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['helper_count', 'pickup_floor', 'waiting_minutes']));
  });

  it('more helpers than the admin max -> 400 too_many_helpers', async () => {
    const res = await request(app).post('/api/pricing/quote').send({ ...PAYLOAD, helper_count: 9 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('too_many_helpers');
  });

  it('GET /api/pricing/rates discloses vehicle rates, extras and tax', async () => {
    const res = await request(app).get('/api/pricing/rates');
    expect(res.status).toBe(200);
    expect(res.body.vehicles.map((v) => v.vehicle_type).sort()).toEqual(['mini_tractor', 'mini_truck', 'pickup']);
    expect(res.body).toHaveProperty('other_charges.parking');
    expect(res.body).toHaveProperty('tax_percent');
  });

  it('admin-configured extras + tax change the quote (no hardcoded rates)', async (ctx) => {
    if (!settingsReady) return ctx.skip();
    const tok = await superToken();
    const put = (key, value) =>
      request(app)
        .put(`/api/admin/control-center/settings/${key}`)
        .set('Authorization', `Bearer ${tok}`)
        .send({ value });
    expect((await put('pricing.toll_flat_paise', 8000)).status).toBe(200);
    expect((await put('pricing.stairs_per_floor_paise', 3000)).status).toBe(200);
    expect((await put('pricing.tax_percent', 18)).status).toBe(200);

    const base = await request(app).post('/api/pricing/quote').send(PAYLOAD);
    const res = await request(app)
      .post('/api/pricing/quote')
      .send({ ...PAYLOAD, toll_route: true, pickup_floor: 2 });
    const b = res.body.breakdown;
    const by = Object.fromEntries(b.other_charges.map((l) => [l.code, l.amount]));
    expect(by.toll).toBe(80);
    expect(by.stairs).toBe(60);
    expect(b.tax.percent).toBe(18);
    expect(b.subtotal).toBeCloseTo(base.body.breakdown.subtotal + 140, 2);
    expect(b.total).toBeCloseTo(b.subtotal * 1.18, 2);
  });

  it('booking stores its breakdown; price_rs equals the breakdown total', async () => {
    const token = await userToken();
    const res = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${token}`)
      .send({
        ...PAYLOAD,
        pickup: { address: '12 MG Road, Indore', lat: 0, lng: 0 },
        drop: { address: '45 AB Road, Indore', lat: 0, lng: 1 },
        item_description: '2 bed + almari',
        helper_count: 2,
      });
    expect(res.status).toBe(201);
    const bk = res.body.booking;
    expect(bk.price_breakdown).toBeTruthy();
    expect(bk.price_breakdown.helper_charge.count).toBe(2);
    expect(bk.price_rs).toBe(bk.price_breakdown.total);
    expect(bk.helper_needed).toBe(true);

    // Persisted: re-read through the API.
    const got = await request(app).get(`/api/bookings/${bk.id}`).set('Authorization', `Bearer ${token}`);
    expect(got.status).toBe(200);
    expect(got.body.booking.price_breakdown).toEqual(bk.price_breakdown);
  });

  it('idempotency: same key + changed extras -> 422; extras-free replay still 200', async () => {
    const token = await userToken();
    const body = {
      ...PAYLOAD,
      pickup: { address: '12 MG Road, Indore', lat: 0, lng: 0 },
      drop: { address: '45 AB Road, Indore', lat: 0, lng: 1 },
      item_description: '2 bed + almari',
    };
    const send = (b) =>
      request(app)
        .post('/api/bookings')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', 'price-v3-key')
        .send(b);
    expect((await send(body)).status).toBe(201);
    expect((await send(body)).status).toBe(200);
    expect((await send({ ...body, needs_parking: true })).status).toBe(422);
  });
});

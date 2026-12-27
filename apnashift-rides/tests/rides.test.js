// Ride lifecycle tests (MSSQL test DB). Requires ApnaShiftDB_test + migration 018.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const path = require('node:path');

const hasDb = !!process.env.MSSQL_USER;
const describeDb = hasDb ? describe : describe.skip;

let app;
let query;
let pool;

// Test identities (unique phones per run to avoid clashes with backend suite).
const PHONE_USER = '9555000111';
const PHONE_USER2 = '9555000112';
const PHONE_DRIVER = '9555000211';
const PHONE_DRIVER2 = '9555000212';
const SECRET = process.env.JWT_SECRET;

function sign(id, role) {
  return jwt.sign({ id, role }, SECRET, { expiresIn: '1h' });
}

async function ensureSchema() {
  // Apply full backend MSSQL schema (includes 018 rides) into the test DB.
  const fs = require('node:fs');
  const dir = path.join(__dirname, '..', '..', 'apnashift-backend', 'db', 'mssql');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const sql = require('mssql');
  const cfg = {
    user: process.env.MSSQL_USER,
    password: process.env.MSSQL_PASSWORD,
    server: process.env.MSSQL_SERVER ?? 'localhost',
    ...(process.env.MSSQL_PORT ? { port: Number(process.env.MSSQL_PORT) } : {}),
    database: process.env.MSSQL_DATABASE,
    options: {
      encrypt: (process.env.MSSQL_ENCRYPT ?? 'false') === 'true',
      trustServerCertificate: (process.env.MSSQL_TRUST_CERT ?? 'true') === 'true',
    },
  };
  const pool0 = await new sql.ConnectionPool(cfg).connect();
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const batches = text.split(/^\s*GO\s*$/gim);
    for (const b of batches) {
      if (b.trim()) await pool0.request().batch(b);
    }
  }
  await pool0.close();
}

async function seedUser(phone) {
  const r = await query(
    `IF NOT EXISTS (SELECT 1 FROM users WHERE phone = @p1)
     INSERT INTO users (name, phone, password_hash) VALUES ('Ride Test', @p1, 'x');
     SELECT id FROM users WHERE phone = @p1`,
    [phone],
  );
  return r.rows[0].id;
}

async function seedDriver(phone) {
  const r = await query(
    `IF NOT EXISTS (SELECT 1 FROM drivers WHERE phone = @p1)
     INSERT INTO drivers (name, phone, password_hash, vehicle_type, vehicle_number,
                          is_verified, is_active, application_ref)
     VALUES ('Ride Driver', @p1, 'x', 'Pickup', 'MP09TEST01', 1, 1, @p2);
     SELECT id FROM drivers WHERE phone = @p1`,
    [phone, `REF-${phone}`],
  );
  return r.rows[0].id;
}

describeDb('rides service (DB)', () => {
  let userToken;
  let user2Token;
  let driverToken;
  let driver2Token;
  let userId;
  let driverId;
  let driver2Id;

  beforeAll(async () => {
    process.env.RIDES_PORT = process.env.RIDES_PORT ?? '3001';
    ({ app } = await import('../src/app.js'));
    ({ query, pool } = await import('../src/db.js'));
    await ensureSchema();
  });

  afterAll(async () => {
    try {
      await query(`DELETE FROM ride_offers`, []);
      await query(`DELETE FROM rides`, []);
      await query(`DELETE FROM driver_presence`, []);
    } catch {
      // best-effort cleanup
    }
    if (pool) await pool.end().catch(() => {});
  });

  beforeEach(async () => {
    await query(`DELETE FROM ride_offers`, []);
    await query(`DELETE FROM rides`, []);
    await query(`DELETE FROM driver_presence`, []);
    await query(`DELETE FROM users WHERE phone IN (@p1, @p2)`, [PHONE_USER, PHONE_USER2]);
    await query(
      `DELETE FROM drivers WHERE phone IN (@p1, @p2)`,
      [PHONE_DRIVER, PHONE_DRIVER2],
    );

    userId = await seedUser(PHONE_USER);
    const user2Id = await seedUser(PHONE_USER2);
    driverId = await seedDriver(PHONE_DRIVER);
    driver2Id = await seedDriver(PHONE_DRIVER2);

    userToken = sign(userId, 'user');
    user2Token = sign(user2Id, 'user');
    driverToken = sign(driverId, 'driver');
    driver2Token = sign(driver2Id, 'driver');
  });

  const rideBody = {
    pickup_lat: 23.2599,
    pickup_lng: 77.4126,
    pickup_address: 'Bhopal Junction, Bhopal',
    drop_lat: 23.2350,
    drop_lng: 77.4000,
    drop_address: 'MP Nagar, Bhopal',
  };

  it('health is public', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('create ride requires auth', async () => {
    const res = await request(app).post('/api/rides').send(rideBody);
    expect(res.status).toBe(401);
  });

  it('create ride rejects driver role', async () => {
    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${driverToken}`)
      .send(rideBody);
    expect(res.status).toBe(403);
  });

  it('passenger creates ride with fare estimate', async () => {
    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.ride.status).toBe('searching');
    expect(Number(res.body.ride.fare_estimate)).toBeGreaterThanOrEqual(50);
    expect(res.body.matched_drivers).toBe(0);
  });

  it('second open ride for same passenger -> 409 active_ride_exists', async () => {
    await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody)
      .expect(201);
    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('active_ride_exists');
  });

  it('validation: bad lat -> 400', async () => {
    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ ...rideBody, pickup_lat: 999 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
  });

  it('matching: online driver nearby gets an offer', async () => {
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: true, lat: 23.2599, lng: 77.4126 })
      .expect(200);

    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    expect(res.status).toBe(201);
    expect(res.body.matched_drivers).toBe(1);

    const offers = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(offers.status).toBe(200);
    expect(offers.body.offers).toHaveLength(1);
    expect(offers.body.offers[0].ride.id).toBe(res.body.ride.id);
  });

  it('accept assigns ride; other pending offers declined; second accept fails', async () => {
    // Two online drivers near pickup.
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: true, lat: 23.2599, lng: 77.4126 });
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driver2Token}`)
      .send({ online: true, lat: 23.2601, lng: 77.4128 });

    const created = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    expect(created.body.matched_drivers).toBe(2);
    const rideId = created.body.ride.id;

    const offers1 = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driverToken}`);
    const offer1 = offers1.body.offers[0];

    const accept = await request(app)
      .post(`/api/driver/rides/offers/${offer1.offer_id}/accept`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(accept.status).toBe(200);
    expect(accept.body.ride.status).toBe('accepted');
    expect(accept.body.ride.id).toBe(rideId);

    // Driver2's offer is no longer pending.
    const offers2 = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driver2Token}`);
    expect(offers2.body.offers).toHaveLength(0);

    // Driver2 cannot accept a stale/declined offer.
    const stale = await request(app)
      .post(`/api/driver/rides/offers/${offer1.offer_id}/accept`)
      .set('Authorization', `Bearer ${driver2Token}`);
    expect(stale.status).toBe(409);
  });

  it('decline marks offer declined', async () => {
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: true, lat: 23.2599, lng: 77.4126 });

    await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);

    const offers = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driverToken}`);
    const offerId = offers.body.offers[0].offer_id;

    const res = await request(app)
      .post(`/api/driver/rides/offers/${offerId}/decline`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);

    const after = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driverToken}`);
    expect(after.body.offers).toHaveLength(0);
  });

  it('driver progresses accepted -> arrived -> in_progress -> completed', async () => {
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: true, lat: 23.2599, lng: 77.4126 });
    const created = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    const offers = await request(app)
      .get('/api/driver/rides/offers')
      .set('Authorization', `Bearer ${driverToken}`);
    await request(app)
      .post(`/api/driver/rides/offers/${offers.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(200);

    const rideId = created.body.ride.id;
    await request(app)
      .post(`/api/driver/rides/${rideId}/status`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ status: 'arrived' })
      .expect(200);
    await request(app)
      .post(`/api/driver/rides/${rideId}/status`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ status: 'in_progress' })
      .expect(200);
    const done = await request(app)
      .post(`/api/driver/rides/${rideId}/status`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ status: 'completed' });
    expect(done.status).toBe(200);
    expect(done.body.ride.status).toBe('completed');
    expect(done.body.ride.fare_final).toBeTruthy();

    // Invalid jump completed -> arrived
    const bad = await request(app)
      .post(`/api/driver/rides/${rideId}/status`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ status: 'arrived' });
    expect(bad.status).toBe(409);
  });

  it('passenger cancels searching ride', async () => {
    const created = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    const res = await request(app)
      .post(`/api/rides/${created.body.ride.id}/cancel`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ reason: 'changed_plan' });
    expect(res.status).toBe(200);
    expect(res.body.ride.status).toBe('cancelled');
    expect(res.body.ride.cancelled_by).toBe('passenger');
  });

  it('stranger cannot see ride detail', async () => {
    const created = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    const res = await request(app)
      .get(`/api/rides/${created.body.ride.id}`)
      .set('Authorization', `Bearer ${user2Token}`);
    expect(res.status).toBe(404);
  });

  it('presence offline removes driver from matching', async () => {
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: true, lat: 23.2599, lng: 77.4126 });
    await request(app)
      .post('/api/driver/rides/presence')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ online: false })
      .expect(200);

    const res = await request(app)
      .post('/api/rides')
      .set('Authorization', `Bearer ${userToken}`)
      .send(rideBody);
    expect(res.body.matched_drivers).toBe(0);
  });
});

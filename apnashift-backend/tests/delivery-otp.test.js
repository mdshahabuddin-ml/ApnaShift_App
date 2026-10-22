// Delivery verification OTP (DB): in_transit mints a stable code the
// customer reads from GET /api/bookings/:id; the driver can only complete
// the delivery with that code. Covers: mint + stable re-read, required /
// wrong / locked / expired paths, legacy NULL-secret skip, and that a
// failed OTP never advances the status.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from './helpers/db.js';

const HAS_DB = hasTestDb;
const describeDb = HAS_DB ? describe : describe.skip;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = HAS_DB ? makeTestClient() : null;

let phoneSeq = 9960000000;
function nextPhone() {
  phoneSeq += 1;
  return String(phoneSeq);
}

function bookingPayload() {
  return {
    pickup: { address: '12 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
    drop: { address: '45 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
    vehicle_type: 'mini_truck',
    helper_needed: false,
    item_description: 'samaan',
  };
}

async function makeUser(phone) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'OTP User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body;
}

async function makeDriver(phone) {
  const res = await request(app).post('/api/drivers/register').send({
    name: 'OTP Driver',
    phone,
    password: 'password123',
    vehicle_type: 'mini_truck',
    vehicle_number: `MP${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  return res.body;
}

// user + driver + booking accepted -> arrived -> in_transit (OTP minted).
async function setupInTransit() {
  const user = await makeUser(nextPhone());
  const driver = await makeDriver(nextPhone());
  const auth = { Authorization: `Bearer ${driver.token}` };
  const created = await request(app)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${user.token}`)
    .send(bookingPayload());
  expect(created.status).toBe(201);
  const id = created.body.booking.id;
  await request(app).patch(`/api/driver/bookings/${id}/accept`).set(auth).expect(200);
  await request(app)
    .patch(`/api/driver/bookings/${id}/status`)
    .set(auth)
    .send({ status: 'arrived' })
    .expect(200);
  await request(app)
    .patch(`/api/driver/bookings/${id}/status`)
    .set(auth)
    .send({ status: 'in_transit' })
    .expect(200);
  return { user, driver, auth, bookingId: id };
}

async function customerOtp(userToken, bookingId) {
  const res = await request(app)
    .get(`/api/bookings/${bookingId}`)
    .set('Authorization', `Bearer ${userToken}`);
  expect(res.status).toBe(200);
  return res.body.booking.delivery_otp;
}

describeDb('delivery verification OTP (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
  });

  it('in_transit mints a 6-digit code; customer reads the SAME code on re-poll', async () => {
    const { user, bookingId } = await setupInTransit();
    const otp = await customerOtp(user.token, bookingId);
    expect(otp).toMatch(/^\d{6}$/);
    const again = await customerOtp(user.token, bookingId);
    expect(again).toBe(otp); // stable — tracking polls never invalidate it
  });

  it('delivered without otp -> 400 delivery_otp_required; status unchanged', async () => {
    const { auth, bookingId } = await setupInTransit();
    const r = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('delivery_otp_required');
    const row = await client.query('SELECT status FROM bookings WHERE id = $1', [bookingId]);
    expect(row.rows[0].status).toBe('in_transit');
  });

  it('wrong otp -> 400 otp_invalid + attempt counted; correct otp delivers', async () => {
    const { user, auth, bookingId } = await setupInTransit();
    const otp = await customerOtp(user.token, bookingId);

    const wrong = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp: otp === '111111' ? '222222' : '111111' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('otp_invalid');
    const attempts = await client.query(
      'SELECT delivery_otp_attempts FROM bookings WHERE id = $1',
      [bookingId],
    );
    expect(Number(attempts.rows[0].delivery_otp_attempts)).toBe(1);

    const ok = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp });
    expect(ok.status).toBe(200);
    expect(ok.body.booking.status).toBe('delivered');
  });

  it('5 wrong tries -> otp_locked; customer re-read re-mints a fresh code', async () => {
    const { user, auth, bookingId } = await setupInTransit();
    const otp = await customerOtp(user.token, bookingId);
    for (let i = 0; i < 5; i++) {
      const wrongCode = String(100000 + ((parseInt(otp, 10) + i + 1) % 900000));
      const r = await request(app)
        .patch(`/api/driver/bookings/${bookingId}/status`)
        .set(auth)
        .send({ status: 'delivered', otp: wrongCode });
      expect(r.status).toBe(400);
    }
    const locked = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toBe('otp_locked');

    // Customer refresh = regenerate (attempts reset, new code works).
    const fresh = await customerOtp(user.token, bookingId);
    expect(fresh).toMatch(/^\d{6}$/);
    const ok = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp: fresh });
    expect(ok.status).toBe(200);
  });

  it('expired otp -> otp_expired; customer re-read re-mints', async () => {
    const { user, auth, bookingId } = await setupInTransit();
    const otp = await customerOtp(user.token, bookingId);
    await client.query('UPDATE bookings SET delivery_otp_expires = $1 WHERE id = $2', [
      new Date(Date.now() - 1000),
      bookingId,
    ]);
    const expired = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp });
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('otp_expired');

    const fresh = await customerOtp(user.token, bookingId);
    const ok = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp: fresh });
    expect(ok.status).toBe(200);
  });

  it('legacy trip (NULL secret) delivers without an otp', async () => {
    const { auth, bookingId } = await setupInTransit();
    await client.query(
      'UPDATE bookings SET delivery_otp_secret = NULL, delivery_otp_expires = NULL WHERE id = $1',
      [bookingId],
    );
    const ok = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered' });
    expect(ok.status).toBe(200);
    expect(ok.body.booking.status).toBe('delivered');
  });

  it('otp is never exposed to the driver or in the bookings list', async () => {
    const { user, driver, bookingId } = await setupInTransit();
    const otp = await customerOtp(user.token, bookingId);
    expect(otp).toMatch(/^\d{6}$/);

    const driverDetail = await request(app)
      .get(`/api/driver/bookings`)
      .set('Authorization', `Bearer ${driver.token}`);
    expect(driverDetail.status).toBe(200);
    expect(JSON.stringify(driverDetail.body)).not.toContain('delivery_otp');

    const list = await request(app)
      .get('/api/bookings?limit=20')
      .set('Authorization', `Bearer ${user.token}`);
    expect(list.status).toBe(200);
    // List endpoint carries no OTP (detail only).
    expect(JSON.stringify(list.body)).not.toContain('delivery_otp');
  });
});

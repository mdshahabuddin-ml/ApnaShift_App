// One-shot end-to-end narrative: register → quote → idempotent create →
// admin dispatch + bells → trip states → GPS throttle + freshness →
// OTP lockout → deliver → rating → audit + read-all cleanup.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from '../helpers/db.js';
import { createJourney, bookingPayload, nextPhone } from './helpers/journey.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const client = hasTestDb ? makeTestClient() : null;

describeDb('regression: happy path journey (DB)', () => {
  let J;
  let admin;

  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
    J = createJourney(client);
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    admin = await J.createAdmin(nextPhone());
  });

  it('full chain: register → quote → idempotent book → dispatch → track → OTP deliver → rate', async () => {
    const user = await J.makeUser(nextPhone());
    const decoded = jwt.verify(user.token, process.env.JWT_SECRET);
    expect(decoded.role).toBe('user');
    expect(decoded.id).toBe(user.user.id);
    expect(user.user).not.toHaveProperty('password_hash');

    const driver = await J.createVerifiedDriver(nextPhone());

    const est = await request(app).post('/api/bookings/estimate-price').send(bookingPayload());
    expect(est.status).toBe(200);
    expect(est.body.total).toBeGreaterThan(0);

    const key = 'reg-happy-key-1';
    const createBody = { ...bookingPayload(), price_rs: 1, total: 1 };
    const first = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(createBody);
    expect(first.status).toBe(201);
    const bookingId = first.body.booking.id;
    expect(first.body.booking.price_rs).toBe(est.body.total);
    expect(first.body.booking.status).toBe('pending');

    const replay = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(createBody);
    expect(replay.status).toBe(200);
    expect(replay.body.booking.id).toBe(bookingId);

    const conflict = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .set('Idempotency-Key', key)
      .send(bookingPayload({ item_description: 'different goods' }));
    expect(conflict.status).toBe(422);
    expect(conflict.body.error).toBe('idempotency_conflict');

    const pendingList = await request(app)
      .get('/api/admin/bookings?status=pending')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(pendingList.status).toBe(200);
    expect(pendingList.body.bookings.map((b) => b.id)).toContain(bookingId);

    const assign = await request(app)
      .patch(`/api/admin/bookings/${bookingId}/assign`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ driver_id: driver.id });
    expect(assign.status).toBe(200);
    expect(assign.body.booking.status).toBe('accepted');
    expect(assign.body.booking.driver_id).toBe(driver.id);

    const reassign = await request(app)
      .patch(`/api/admin/bookings/${bookingId}/assign`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ driver_id: driver.id });
    expect(reassign.status).toBe(409);
    expect(reassign.body.error).toBe('invalid_transition');

    const customerBell = await request(app)
      .get('/api/notifications?limit=50')
      .set('Authorization', `Bearer ${user.token}`);
    expect(customerBell.status).toBe(200);
    const customerTypes = customerBell.body.items.map((n) => n.type);
    expect(customerTypes).toContain('booking_created');
    expect(customerTypes).toContain('booking_accepted');

    const driverBell = await request(app)
      .get('/api/notifications?limit=50')
      .set('Authorization', `Bearer ${driver.token}`);
    expect(driverBell.status).toBe(200);
    expect(driverBell.body.items.map((n) => n.type)).toContain('assignment_received');

    const arrived = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ status: 'arrived' });
    expect(arrived.status).toBe(200);

    const inTransit = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ status: 'in_transit' });
    expect(inTransit.status).toBe(200);

    const prevGap = process.env.TRACK_MIN_INTERVAL_MS;
    process.env.TRACK_MIN_INTERVAL_MS = '3000';
    try {
      for (let i = 1; i <= 4; i += 1) {
        const post = await request(app)
          .post(`/api/driver/bookings/${bookingId}/location`)
          .set('Authorization', `Bearer ${driver.token}`)
          .send({ lat: 22.72 + i * 0.001, lng: 75.86, accuracy_m: 5 });
        if (i === 1) {
          expect(post.status).toBe(201);
        } else {
          expect(post.status).toBe(429);
          expect(post.body.error).toBe('too_many_attempts');
          expect(post.headers['retry-after']).toBeTruthy();
        }
      }
    } finally {
      process.env.TRACK_MIN_INTERVAL_MS = prevGap;
    }

    const loc = await request(app)
      .get(`/api/bookings/${bookingId}/location`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(loc.status).toBe(200);
    expect(loc.body.tracking.state).toBe('live');
    expect(typeof loc.body.tracking.last_updated).toBe('string');
    expect(loc.body.tracking.points_count).toBeGreaterThanOrEqual(1);
    expect(loc.body.driver).not.toHaveProperty('phone');

    const otp = await J.fetchOtp(user.token, bookingId);
    expect(otp).toMatch(/^\d{6}$/);

    const wrongCode = otp === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) {
      const wrong = await request(app)
        .patch(`/api/driver/bookings/${bookingId}/status`)
        .set('Authorization', `Bearer ${driver.token}`)
        .send({ status: 'delivered', otp: wrongCode });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('otp_invalid');
      expect(JSON.stringify(wrong.body)).not.toContain(otp);
    }

    const locked = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ status: 'delivered', otp });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toBe('otp_locked');

    const freshOtp = await J.fetchOtp(user.token, bookingId);
    expect(freshOtp).toMatch(/^\d{6}$/);

    const delivered = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ status: 'delivered', otp: freshOtp });
    expect(delivered.status).toBe(200);
    expect(delivered.body.booking.status).toBe('delivered');

    const row = await J.bookingRow(bookingId);
    expect(row.status).toBe('delivered');
    expect(row.delivered_at).toBeTruthy();

    const createdAudit = await client.query(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'booking.created' AND entity_id = $1",
      [bookingId],
    );
    expect(Number(createdAudit.rows[0].n)).toBe(1);
    const assignAudit = await client.query(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'booking.assign'",
    );
    expect(Number(assignAudit.rows[0].n)).toBe(1);

    const payment = await J.paymentByBooking(bookingId);
    expect(payment.payment_method).toBe('upi');
    expect(payment.payment_status).toBe('collected');

    const rating = await request(app)
      .post(`/api/bookings/${bookingId}/rating`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ stars: 5, comment: 'smooth shift' });
    expect(rating.status).toBe(201);
    expect(rating.body.rating.stars).toBe(5);

    const fetchedRating = await request(app)
      .get(`/api/bookings/${bookingId}/rating`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(fetchedRating.status).toBe(200);
    expect(fetchedRating.body.rating.stars).toBe(5);

    const rateAgain = await request(app)
      .post(`/api/bookings/${bookingId}/rating`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ stars: 1 });
    expect(rateAgain.status).toBe(409);
    expect(rateAgain.body.error).toBe('already_rated');

    const afterRate = await J.bookingRow(bookingId);
    expect(afterRate.status).toBe('delivered');

    const unreadBefore = await request(app)
      .get('/api/notifications/unread-count')
      .set('Authorization', `Bearer ${user.token}`);
    expect(unreadBefore.status).toBe(200);
    expect(unreadBefore.body.unread).toBeGreaterThan(0);

    const readAll = await request(app)
      .post('/api/notifications/read-all')
      .set('Authorization', `Bearer ${user.token}`);
    expect(readAll.status).toBe(200);
    expect(readAll.body.updated).toBe(unreadBefore.body.unread);

    const unreadAfter = await request(app)
      .get('/api/notifications/unread-count')
      .set('Authorization', `Bearer ${user.token}`);
    expect(unreadAfter.body.unread).toBe(0);

    const listed = await request(app)
      .get('/api/notifications?limit=50')
      .set('Authorization', `Bearer ${user.token}`);
    expect(listed.body.items.length).toBeGreaterThan(0);
    expect(listed.body.items.every((n) => n.read_at)).toBe(true);
  });
});

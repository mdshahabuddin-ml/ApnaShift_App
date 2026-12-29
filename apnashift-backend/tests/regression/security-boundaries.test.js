// Explicit guards for the security audit: 100kb body limit, malformed
// JSON, bounded collections, error hygiene (no value echo, no stack),
// id-param safety, malformed JWT, rate-limiter wiring, OTP failure codes.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from '../helpers/db.js';
import { createJourney, bookingPayload, nextPhone } from './helpers/journey.js';

const describeDb = hasTestDb ? describe : describe.skip;
const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const client = hasTestDb ? makeTestClient() : null;

describeDb('regression: security boundaries (DB)', () => {
  let J;
  let user;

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
    user = await J.makeUser(nextPhone());
  });

  it('JSON body over 100kb rejected before parsing; server stays healthy', async () => {
    const payload = JSON.stringify({ ...bookingPayload(), pad: 'x'.repeat(110 * 1024) });
    const big = await request(app)
      .post('/api/bookings/estimate-price')
      .set('Content-Type', 'application/json')
      .send(payload);
    expect(big.status).toBe(413);
    expect(big.body.ok).toBe(false);
    expect(big.body).not.toHaveProperty('stack');

    const healthy = await request(app).post('/api/bookings/estimate-price').send(bookingPayload());
    expect(healthy.status).toBe(200);
  });

  it('malformed JSON → 400 invalid_json without parser details', async () => {
    const broken = await request(app)
      .post('/api/bookings/estimate-price')
      .set('Content-Type', 'application/json')
      .send('{"pickup":');
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ ok: false, error: 'invalid_json' });
  });

  it('oversized constrained collection → validation_failed; process healthy after', async () => {
    const questions = Array.from({ length: 300 }, (_, i) => ({
      question_key: 'first_school',
      answer: `answer-${i}`,
    }));
    const res = await request(app).post('/api/auth/register').send({
      name: 'Boundary User',
      phone: nextPhone(),
      password: 'password123',
      security_questions: questions,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
    expect(Array.isArray(res.body.details)).toBe(true);
    expect(res.body.details.length).toBeGreaterThan(0);

    const healthy = await request(app).post('/api/bookings/estimate-price').send(bookingPayload());
    expect(healthy.status).toBe(200);
  });

  it('validation errors never echo submitted values; bodies carry no stack', async () => {
    const sentinel = 'LeakedSecretCantElide1234567890'.repeat(6);
    const res = await request(app).post('/api/auth/register').send({
      name: 'Boundary User',
      phone: nextPhone(),
      password: sentinel,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(sentinel);
    expect(raw).not.toContain(sentinel.slice(0, 32));
    expect(res.body).not.toHaveProperty('stack');
    expect(res.body.details.length).toBeGreaterThan(0);
    for (const detail of res.body.details) {
      expect(JSON.stringify(detail)).not.toContain(sentinel);
      expect(JSON.stringify(detail)).not.toContain(sentinel.slice(0, 32));
    }
  });

  it('garbage id params → 404 not 500; malformed JWT → 401 invalid_token', async () => {
    const garbage = await request(app)
      .get('/api/bookings/not-a-uuid-at-all')
      .set('Authorization', `Bearer ${user.token}`);
    expect(garbage.status).toBe(404);
    expect(garbage.body.ok).toBe(false);

    const randomUuid = await request(app)
      .get('/api/bookings/00000000-0000-4000-8000-000000000000')
      .set('Authorization', `Bearer ${user.token}`);
    expect(randomUuid.status).toBe(404);
    expect(randomUuid.body.ok).toBe(false);

    const malformed = await request(app)
      .get('/api/bookings')
      .set('Authorization', 'Bearer not.a.jwt');
    expect(malformed.status).toBe(401);
    expect(malformed.body.error).toBe('invalid_token');
  });

  it('rate-limit headers emitted on auth responses (limiter wired)', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ phone: '9999999999', password: 'wrong-pass-123' });
    expect([401, 429]).toContain(res.status);
    const header = res.headers['ratelimit'] ?? res.headers['ratelimit-policy'];
    expect(header).toBeTruthy();
  });

  it('OTP failures: wrong → otp_invalid, locked → otp_locked; codes never echoed', async () => {
    const driver = await J.createVerifiedDriver(nextPhone());
    const booking = await J.createBooking(user.token);
    await J.acceptBooking(driver.token, booking.id);
    await J.advance(driver.token, booking.id, 'arrived', user.token);
    await J.advance(driver.token, booking.id, 'in_transit', user.token);
    const otp = await J.fetchOtp(user.token, booking.id);
    expect(otp).toMatch(/^\d{6}$/);

    const wrongCode = otp === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) {
      const wrong = await request(app)
        .patch(`/api/driver/bookings/${booking.id}/status`)
        .set('Authorization', `Bearer ${driver.token}`)
        .send({ status: 'delivered', otp: wrongCode });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('otp_invalid');
      expect(JSON.stringify(wrong.body)).not.toContain(otp);
      expect(wrong.body).not.toHaveProperty('stack');
    }

    const locked = await request(app)
      .patch(`/api/driver/bookings/${booking.id}/status`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ status: 'delivered', otp });
    expect(locked.status).toBe(400);
    expect(locked.body.error).toBe('otp_locked');
    expect(JSON.stringify(locked.body)).not.toContain(otp);
    expect(locked.body).not.toHaveProperty('stack');
  });
});

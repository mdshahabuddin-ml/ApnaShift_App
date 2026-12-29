// Self-service password reset WITHOUT OTP — security questions + email link.
// Run: npx vitest run tests/security-reset.test.js
// Skips if no test DB (MSSQL_* or TEST_DATABASE_URL).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { makeTestClient, hasTestDb, truncateRaw } from './helpers/db.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';

const HAS_DB = hasTestDb;
const describeDb = HAS_DB ? describe : describe.skip;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = HAS_DB ? makeTestClient() : null;

let phoneCounter = 9882000000;
function nextPhone() {
  phoneCounter += 1;
  return String(phoneCounter).slice(0, 10);
}

const QUESTIONS = [
  { question_key: 'first_school', answer: 'St. Mary High' },
  { question_key: 'birth_city', answer: 'Indore' },
];

async function registerWithRecovery(phone, { email } = {}) {
  return request(app).post('/api/auth/register').send({
    name: 'Reset User',
    phone,
    password: 'password123',
    ...(email ? { email } : {}),
    security_questions: QUESTIONS,
  });
}

describeDb('security-question + email password reset (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await client.query(await readFile(path.join(root, 'db', 'schema.sql'), 'utf8'));
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateRaw(
      client,
      'TRUNCATE users, drivers, admins, bookings, ratings, password_reset_otps, password_reset_tokens, account_security_questions RESTART IDENTITY CASCADE',
    );
  });

  it('register stores 2 security questions + email', async () => {
    const phone = nextPhone();
    const reg = await registerWithRecovery(phone, {
      email: `user${phone}@example.com`,
    });
    expect(reg.status).toBe(201);
    expect(reg.body.user.email).toBe(`user${phone}@example.com`);

    const forgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone, method: 'questions' });
    expect(forgot.status).toBe(200);
    expect(forgot.body.questions).toHaveLength(2);
    expect(forgot.body.questions[0].text).toMatch(/\?/);
  });

  it('full questions flow: forgot -> wrong answers -> reset -> login', async () => {
    const phone = nextPhone();
    expect((await registerWithRecovery(phone)).status).toBe(201);

    const forgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone, method: 'questions' });
    expect(forgot.status).toBe(200);

    const wrong = await request(app).post('/api/auth/reset-password').send({
      phone,
      method: 'questions',
      answers: ['nope', 'wrong'],
      new_password: 'newpass123',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('invalid_answers');

    const reset = await request(app).post('/api/auth/reset-password').send({
      phone,
      method: 'questions',
      answers: ['ST. MARY   high', 'indore'],
      new_password: 'newpass123',
    });
    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ phone, password: 'newpass123' });
    expect(login.status).toBe(200);
  });

  it('questions reset lockout: 5 wrong answers -> 429 too_many_attempts', async () => {
    const phone = nextPhone();
    expect((await registerWithRecovery(phone)).status).toBe(201);

    for (let i = 0; i < 5; i++) {
      const wrong = await request(app).post('/api/auth/reset-password').send({
        phone,
        method: 'questions',
        answers: ['nope', 'wrong'],
        new_password: 'newpass123',
      });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('invalid_answers');
    }

    // Locked: even CORRECT answers are refused until the window passes.
    const locked = await request(app).post('/api/auth/reset-password').send({
      phone,
      method: 'questions',
      answers: ['ST. MARY   high', 'indore'],
      new_password: 'newpass123',
    });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('too_many_attempts');
  });

  it('questions not set -> 400 security_questions_not_set', async () => {
    const phone = nextPhone();
    await request(app)
      .post('/api/auth/register')
      .send({ name: 'No Q', phone, password: 'password123' });

    const forgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone, method: 'questions' });
    expect(forgot.status).toBe(400);
    expect(forgot.body.error).toBe('security_questions_not_set');
  });

  it('email flow: forgot returns debug link (dev) -> reset -> login', async () => {
    const phone = nextPhone();
    const email = `mail${phone}@example.com`;
    expect((await registerWithRecovery(phone, { email })).status).toBe(201);

    const forgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone, method: 'email' });
    expect(forgot.status).toBe(200);
    expect(forgot.body.ok).toBe(true);
    // test/dev env me debug link milta hai (EMAIL_DEV_RETURN unset -> non-prod)
    expect(forgot.body.debug_reset_token).toMatch(/^[a-f0-9]{64}$/);
    const token = forgot.body.debug_reset_token;

    const bad = await request(app).post('/api/auth/reset-password').send({
      method: 'email',
      token: 'f'.repeat(64),
      new_password: 'newpass123',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_reset_token');

    const reset = await request(app).post('/api/auth/reset-password').send({
      method: 'email',
      token,
      new_password: 'newpass123',
    });
    expect(reset.status).toBe(200);

    // token single-use
    const reuse = await request(app).post('/api/auth/reset-password').send({
      method: 'email',
      token,
      new_password: 'another123',
    });
    expect(reuse.status).toBe(400);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ phone, password: 'newpass123' });
    expect(login.status).toBe(200);
  });

  it('email forgot: unknown phone / no email still ok:true (enumeration)', async () => {
    const unknown = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone: nextPhone(), method: 'email' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.ok).toBe(true);
    expect(unknown.body.debug_reset_token).toBeUndefined();

    const noEmail = nextPhone();
    await request(app)
      .post('/api/auth/register')
      .send({ name: 'No Mail', phone: noEmail, password: 'password123' });
    const res = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone: noEmail, method: 'email' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.debug_reset_token).toBeUndefined();
  });

  it('validation: bad phone/method/answers/token -> 400', async () => {
    const badForgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone: '123', method: 'questions' });
    expect(badForgot.status).toBe(400);

    const badMethod = await request(app)
      .post('/api/auth/forgot-password')
      .send({ phone: nextPhone(), method: 'sms' });
    expect(badMethod.status).toBe(400);

    const badReset = await request(app).post('/api/auth/reset-password').send({
      phone: nextPhone(),
      method: 'questions',
      answers: ['only-one'],
      new_password: 'short',
    });
    expect(badReset.status).toBe(400);

    const legacyOtpBody = await request(app).post('/api/auth/reset-password').send({
      phone: nextPhone(),
      otp: '123456',
      new_password: 'password123',
    });
    expect(legacyOtpBody.status).toBe(400);
  });

  it('PATCH /api/auth/me updates email; duplicate -> 409', async () => {
    const phone = nextPhone();
    const reg = await registerWithRecovery(phone, {
      email: `first${phone}@example.com`,
    });
    expect(reg.status).toBe(201);
    const token = reg.body.token;

    const upd = await request(app)
      .patch('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: `second${phone}@example.com` });
    expect(upd.status).toBe(200);
    expect(upd.body.user.email).toBe(`second${phone}@example.com`);

    const other = nextPhone();
    await registerWithRecovery(other, { email: `taken${phone}@example.com` });
    const dupe = await request(app)
      .patch('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: `taken${phone}@example.com` });
    expect(dupe.status).toBe(409);
    expect(dupe.body.error).toBe('email_taken');
  });
});

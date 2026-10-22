// WhatsApp booking foundation (no Meta credentials required).
// Run: TEST_DATABASE_URL=postgres://USER:PASS@localhost:5433/apnashift_test npx vitest run tests/whatsapp.test.js
// Covers: verify handshake (403/200), malformed bodies (400), unknown phone
// (register prompt, no state), full WA dialog via HTTP webhook (mock
// geocode) -> WHATSAPP booking + driver/admin notify path + audit +
// confirmation, no-double-mint on repeated YES, NAHI cancel, CONFIRMATION
// reprompt, WEB parity on the HTTP route, provider=none suppression,
// Phase-2: IST datetime (14:30 IST -> 09:00Z, past rejected), bell
// booking_created row, booking_source read-path, Meta entry/changes
// envelope + status-callback ack, driver trip WA texts (assigned /
// arriving / completed) gated on WHATSAPP source.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/services/geoapify.js', async (importOriginal) => {
  const mod = await importOriginal();
  const pts = [
    { lat: 22.7196, lng: 75.8577 },
    { lat: 22.7296, lng: 75.8677 },
  ];
  let n = 0;
  return {
    ...mod,
    geoapifyAutocomplete: async (text) => {
      const p = pts[n % pts.length];
      n += 1;
      return [{ lat: p.lat, lng: p.lon ?? p.lng, formatted: `Mock: ${text}` }];
    },
  };
});

import { app } from '../src/app.js';
import { applyTestSchema, truncateAll, makeTestClient, hasTestDb } from './helpers/db.js';
import {
  mockOutboxList,
  clearMockOutbox,
  sendBookingConfirmation,
} from '../src/services/whatsapp.js';

const HAS_DB = hasTestDb;
const describeDb = HAS_DB ? describe : describe.skip;

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const client = HAS_DB ? makeTestClient() : null;

let phoneSeq = 9940000000;
function nextPhone() {
  phoneSeq += 1;
  return String(phoneSeq);
}

async function registerUser(phone) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'WA User', phone, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body;
}

async function waSay(from, text) {
  return request(app).post('/api/whatsapp/webhook').send({ from, text });
}

async function registerDriver(vehicle = 'mini_truck') {
  const phone = nextPhone();
  const res = await request(app).post('/api/drivers/register').send({
    name: 'WA Driver',
    phone,
    password: 'password123',
    vehicle_type: vehicle,
    vehicle_number: `MP${phone.slice(-8)}`,
  });
  expect(res.status).toBe(201);
  await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
  return { token: res.body.token, phone };
}

async function dialogToConfirm(from, when = 'now') {
  let r = await waSay(from, 'HI');
  expect(r.status).toBe(200);
  expect(r.body.reply).toMatch(/Pickup address/i);
  r = await waSay(from, '12 MG Road, Indore');
  expect(r.body.reply).toMatch(/drop address/i);
  r = await waSay(from, '45 AB Road, Indore');
  expect(r.body.reply).toMatch(/Choose a vehicle/i);
  r = await waSay(from, 'mini truck');
  expect(r.body.reply).toMatch(/When do you need it/i);
  r = await waSay(from, when);
  expect(r.body.reply).toMatch(/cash.*upi|upi.*cash/i);
  r = await waSay(from, 'upi');
  expect(r.body.reply).toMatch(/Booking summary/i);
  return r;
}

describeDb('whatsapp booking foundation (DB)', () => {
  beforeAll(async () => {
    await client.connect();
    await applyTestSchema(client, root);
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await truncateAll(client);
    clearMockOutbox();
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    delete process.env.WHATSAPP_PROVIDER;
    delete process.env.WHATSAPP_APP_SECRET;
    delete process.env.WA_DIRECT_SECRET;
  });

  it('GET verify without token is 403 by design', async () => {
    const r = await request(app).get(
      '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=abc',
    );
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
  });

  it('GET verify with matching token echoes challenge', async () => {
    process.env.WHATSAPP_VERIFY_TOKEN = 'test-token-123';
    const r = await request(app).get(
      '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=test-token-123&hub.challenge=abc123',
    );
    expect(r.status).toBe(200);
    expect(r.text).toBe('abc123');
  });

  it('GET verify with wrong token stays 403', async () => {
    process.env.WHATSAPP_VERIFY_TOKEN = 'test-token-123';
    const r = await request(app).get(
      '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=abc123',
    );
    expect(r.status).toBe(403);
  });

  it('malformed bodies get 400 without touching state', async () => {
    const r1 = await request(app).post('/api/whatsapp/webhook').send({ from: nextPhone() });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toBe('validation_failed');
    const r2 = await request(app)
      .post('/api/whatsapp/webhook')
      .send({ from: nextPhone(), text: 'x'.repeat(2001) });
    expect(r2.status).toBe(400);
    const convos = await client.query('SELECT COUNT(*)::int AS n FROM wa_conversations');
    expect(convos.rows[0].n).toBe(0);
  });

  it('unknown phone gets register prompt, no conversation, no booking', async () => {
    const r = await waSay('9922113344', 'HI');
    expect(r.status).toBe(200);
    expect(r.body.reply).toMatch(/register/i);
    expect(r.body.booking).toBeUndefined();
    const convos = await client.query('SELECT COUNT(*)::int AS n FROM wa_conversations');
    expect(convos.rows[0].n).toBe(0);
  });

  it('full dialog mints WHATSAPP booking + audit + confirmation', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await dialogToConfirm(phone);

    const r = await waSay(phone, 'YES');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.booking).toBeDefined();
    expect(r.body.booking.booking_source).toBe('WHATSAPP');
    expect(r.body.booking.payment_method).toBe('upi');
    expect(r.body.booking.status).toBe('pending');

    const row = await client.query('SELECT * FROM bookings WHERE id = $1', [r.body.booking.id]);
    expect(row.rowCount).toBe(1);
    expect(row.rows[0].booking_source).toBe('WHATSAPP');

    const audit = await client.query(
      "SELECT * FROM audit_logs WHERE action = 'booking.created' AND entity_id = $1",
      [r.body.booking.id],
    );
    expect(audit.rowCount).toBe(1);

    const convo = await client.query('SELECT state, booking_id FROM wa_conversations WHERE phone = $1', [
      phone,
    ]);
    expect(convo.rows[0].state).toBe('BOOKING_CREATED');
    expect(convo.rows[0].booking_id).toBe(r.body.booking.id);

    const outbox = mockOutboxList();
    expect(outbox.length).toBeGreaterThan(0);
    const last = outbox[outbox.length - 1];
    expect(last.to).toBe(phone);
    expect(last.text).toContain(r.body.booking.id);
  });

  it('repeated YES after completion cannot mint a second booking', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await dialogToConfirm(phone);
    const first = await waSay(phone, 'YES');
    expect(first.body.booking).toBeDefined();

    const again = await waSay(phone, 'YES');
    expect(again.status).toBe(200);
    expect(again.body.booking).toBeUndefined();

    const count = await client.query(
      'SELECT COUNT(*)::int AS n FROM bookings WHERE user_id = (SELECT id FROM users WHERE phone = $1)',
      [phone],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('NAHI cancels cleanly with no booking', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await dialogToConfirm(phone);
    const r = await waSay(phone, 'NAHI');
    expect(r.status).toBe(200);
    expect(r.body.reply).toMatch(/cancel/i);
    expect(r.body.booking).toBeUndefined();
    const count = await client.query('SELECT COUNT(*)::int AS n FROM bookings');
    expect(count.rows[0].n).toBe(0);
    const convo = await client.query('SELECT state FROM wa_conversations WHERE phone = $1', [phone]);
    expect(convo.rows[0].state).toBe('START');
  });

  it('unknown text at CONFIRMATION reshows summary, no booking', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await dialogToConfirm(phone);
    const r = await waSay(phone, 'shayad kal?');
    expect(r.status).toBe(200);
    expect(r.body.reply).toMatch(/Booking summary/i);
    expect(r.body.booking).toBeUndefined();
  });

  it('bad vehicle choice reprompts, dialog preserved', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await waSay(phone, 'HI');
    await waSay(phone, '12 MG Road, Indore');
    await waSay(phone, '45 AB Road, Indore');
    const r = await waSay(phone, 'helicopter');
    expect(r.body.reply).toMatch(/pickup, mini_truck,? or mini_tractor/i);
    const convo = await client.query('SELECT state FROM wa_conversations WHERE phone = $1', [phone]);
    expect(convo.rows[0].state).toBe('VEHICLE');
  });

  it('HTTP route parity: app bookings still source WEB', async () => {
    const phone = nextPhone();
    const user = await registerUser(phone);
    const r = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        pickup: { address: '12 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
        drop: { address: '45 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
        vehicle_type: 'mini_truck',
        helper_needed: false,
        item_description: 'samaan',
      });
    expect(r.status).toBe(201);
    expect(r.body.booking.booking_source).toBe('WEB');
  });

  it('provider=none suppresses outbound text, dialog still works', async () => {
    process.env.WHATSAPP_PROVIDER = 'none';
    const res = await sendBookingConfirmation('9940000001', {
      bookingId: 'bid-1',
      fareRs: 100,
      paymentMethod: 'upi',
    });
    expect(res.ok).toBe(false);
    expect(mockOutboxList().length).toBe(0);
  });

  // ---- Phase 2 fixes ----

  it('scheduled time is IST: "2030-05-15 14:30" -> 09:00Z + IST summary', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    const summary = await dialogToConfirm(phone, '2030-05-15 14:30');
    // Summary shows the IST wall clock back to the customer (was raw UTC ISO).
    expect(summary.body.reply).toMatch(/Time: 2030-05-15 14:30/);

    const r = await waSay(phone, 'YES');
    expect(r.status).toBe(200);
    expect(r.body.booking).toBeDefined();
    // 14:30 IST == 09:00 UTC — previously stored as 14:30Z (5.5h in future).
    expect(r.body.booking.scheduled_time).toBe('2030-05-15T09:00:00.000Z');
  });

  it('past and garbage datetimes are rejected, dialog stays in DATE_TIME', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    await waSay(phone, 'HI');
    await waSay(phone, '12 MG Road, Indore');
    await waSay(phone, '45 AB Road, Indore');
    await waSay(phone, 'mini truck');

    for (const bad of ['2020-01-01 10:00', '2030-13-45 99:99']) {
      const r = await waSay(phone, bad);
      expect(r.status).toBe(200);
      expect(r.body.reply).toMatch(/Time not understood/i);
    }
    const convo = await client.query('SELECT state FROM wa_conversations WHERE phone = $1', [phone]);
    expect(convo.rows[0].state).toBe('DATE_TIME');
  });

  it('WhatsApp booking queues the customer bell notification (WEB parity)', async () => {
    const phone = nextPhone();
    const user = await registerUser(phone);
    await dialogToConfirm(phone);
    const r = await waSay(phone, 'YES');
    expect(r.body.booking).toBeDefined();

    const notif = await client.query(
      `SELECT recipient_role, recipient_id FROM notifications
        WHERE booking_id = $1 AND type = 'booking_created'`,
      [r.body.booking.id],
    );
    expect(notif.rowCount).toBe(1);
    expect(notif.rows[0].recipient_role).toBe('user');
    expect(notif.rows[0].recipient_id).toBe(user.user.id);
  });

  it('booking_source survives the read path (GET list + detail = WHATSAPP)', async () => {
    const phone = nextPhone();
    const user = await registerUser(phone);
    await dialogToConfirm(phone);
    const r = await waSay(phone, 'YES');
    const bookingId = r.body.booking.id;

    const list = await request(app)
      .get('/api/bookings?limit=20')
      .set('Authorization', `Bearer ${user.token}`);
    expect(list.status).toBe(200);
    const found = list.body.bookings.find((b) => b.id === bookingId);
    expect(found).toBeDefined();
    expect(found.booking_source).toBe('WHATSAPP');

    const detail = await request(app)
      .get(`/api/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${user.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.booking.booking_source).toBe('WHATSAPP');
  });

  it('Meta entry/changes envelope drives the dialog (multi-message batch)', async () => {
    const phone = nextPhone();
    await registerUser(phone);
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '123', display_phone_number: '919999999999' },
                messages: [
                  { from: phone, id: 'wamid.1', type: 'text', text: { body: 'HI' } },
                  { from: phone, id: 'wamid.2', type: 'text', text: { body: '12 MG Road, Indore' } },
                ],
              },
            },
          ],
        },
      ],
    };
    const r = await request(app).post('/api/whatsapp/webhook').send(payload);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.replies).toHaveLength(2);
    expect(r.body.replies[0]).toMatch(/Pickup address/i);
    expect(r.body.replies[1]).toMatch(/drop address/i);

    // Empty text (e.g. Meta image message) still reaches the dialog -> reprompt.
    const img = await request(app)
      .post('/api/whatsapp/webhook')
      .send({
        entry: [
          { changes: [{ value: { messages: [{ from: phone, id: 'wamid.3', type: 'image' }] } }] },
        ],
      });
    expect(img.status).toBe(200);
    expect(img.body.reply).toMatch(/drop address/i);

    const convo = await client.query('SELECT state FROM wa_conversations WHERE phone = $1', [phone]);
    expect(convo.rows[0].state).toBe('DROP');
  });

  it('Meta status callbacks ack 200; invalid bodies still 400', async () => {
    const status = await request(app)
      .post('/api/whatsapp/webhook')
      .send({
        entry: [
          {
            changes: [
              { value: { statuses: [{ id: 'wamid.9', status: 'delivered', chat_id: 'x' }] } },
            ],
          },
        ],
      });
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ ok: true, acked: 'status' });

    // No from + no Meta envelope -> 400, no state.
    const bad = await request(app).post('/api/whatsapp/webhook').send({ text: 'HI' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('validation_failed');

    // Meta envelope with ONLY a from-less entry -> 200 ack (never 400-loop),
    // but nothing runs.
    const empty = await request(app)
      .post('/api/whatsapp/webhook')
      .send({
        entry: [
          { changes: [{ value: { messages: [{ from: '', type: 'text', text: { body: 'HI' } }] } }] },
        ],
      });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ ok: true, reply: '' });
    const convos = await client.query('SELECT COUNT(*)::int AS n FROM wa_conversations');
    expect(convos.rows[0].n).toBe(0);
  });

  it('driver accept/arrived/delivered send WA trip texts (WHATSAPP bookings)', async () => {
    const phone = nextPhone();
    const user = await registerUser(phone);
    const driver = await registerDriver();
    const auth = { Authorization: `Bearer ${driver.token}` };

    await dialogToConfirm(phone);
    const created = await waSay(phone, 'YES');
    const bookingId = created.body.booking.id;

    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/accept`)
      .set(auth)
      .expect(200);
    const afterAccept = mockOutboxList();
    expect(
      afterAccept.some((m) => m.to === phone && m.text.includes('Driver found!')),
    ).toBe(true);

    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'arrived' })
      .expect(200);
    expect(
      mockOutboxList().some((m) => m.to === phone && m.text.includes('arriving soon')),
    ).toBe(true);

    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'in_transit' })
      .expect(200);
    const otp = await request(app)
      .get(`/api/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${user.token}`)
      .then((r) => r.body.booking.delivery_otp);
    expect(otp).toMatch(/^\d{6}$/);
    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp })
      .expect(200);
    expect(
      mockOutboxList().some((m) => m.to === phone && m.text.includes('Trip completed')),
    ).toBe(true);
  });

  it('WEB bookings never send WhatsApp trip texts (source gate)', async () => {
    const phone = nextPhone();
    const user = await registerUser(phone);
    const driver = await registerDriver();
    const auth = { Authorization: `Bearer ${driver.token}` };

    const created = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${user.token}`)
      .send({
        pickup: { address: '12 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
        drop: { address: '45 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
        vehicle_type: 'mini_truck',
        helper_needed: false,
        item_description: 'samaan',
      });
    expect(created.status).toBe(201);
    const bookingId = created.body.booking.id;

    await request(app).patch(`/api/driver/bookings/${bookingId}/accept`).set(auth).expect(200);
    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'arrived' })
      .expect(200);
    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'in_transit' })
      .expect(200);
    const otp = await request(app)
      .get(`/api/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${user.token}`)
      .then((r) => r.body.booking.delivery_otp);
    expect(otp).toMatch(/^\d{6}$/);
    await request(app)
      .patch(`/api/driver/bookings/${bookingId}/status`)
      .set(auth)
      .send({ status: 'delivered', otp })
      .expect(200);

    expect(mockOutboxList().filter((m) => m.to === phone)).toHaveLength(0);
  });
});

// Signature/secret gating (no DB needed — rejects happen before any dialog).
describe('whatsapp webhook signature security', () => {
  const savedEnv = {};
  function setEnv(key, value) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
  });

  function metaPayload(from) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            { value: { messages: [{ from, id: 'wamid.sig', type: 'text', text: { body: 'HI' } }] } },
          ],
        },
      ],
    };
  }

  function signedSend(payload, secret) {
    const body = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
    return request(app)
      .post('/api/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', `sha256=${sig}`)
      .send(body);
  }

  it('unsigned meta payload is 401 when WHATSAPP_APP_SECRET is set', async () => {
    setEnv('WHATSAPP_APP_SECRET', 'meta-secret-abc');
    const r = await request(app).post('/api/whatsapp/webhook').send(metaPayload('9922113344'));
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('invalid_signature');
  });

  it('tampered meta payload fails the signature check', async () => {
    setEnv('WHATSAPP_APP_SECRET', 'meta-secret-abc');
    // Sign one body, then send a different body with that stale signature.
    const signedBody = JSON.stringify(metaPayload(''));
    const sig = crypto.createHmac('sha256', 'meta-secret-abc').update(signedBody).digest('hex');
    const forged = await request(app)
      .post('/api/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', `sha256=${sig}`)
      .send(JSON.stringify(metaPayload('9922556677')));
    expect(forged.status).toBe(401);
    expect(forged.body.error).toBe('invalid_signature');
  });

  it('valid x-hub-signature-256 is accepted', async () => {
    setEnv('WHATSAPP_APP_SECRET', 'meta-secret-xyz');
    // Empty from: signature gate passes, no messages to run -> plain ack.
    const r = await signedSend(metaPayload(''), 'meta-secret-xyz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, reply: '' });
  });

  it('status callbacks are signature-gated too', async () => {
    setEnv('WHATSAPP_APP_SECRET', 'meta-secret-xyz');
    const statusPayload = {
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.9', status: 'delivered' }] } }] }],
    };
    const unsigned = await request(app).post('/api/whatsapp/webhook').send(statusPayload);
    expect(unsigned.status).toBe(401);
    const signed = await signedSend(statusPayload, 'meta-secret-xyz');
    expect(signed.status).toBe(200);
    expect(signed.body).toEqual({ ok: true, acked: 'status' });
  });

  it('direct shape needs x-internal-secret when WA_DIRECT_SECRET is set', async () => {
    setEnv('WA_DIRECT_SECRET', 'tool-secret-1');
    const noHeader = await request(app)
      .post('/api/whatsapp/webhook')
      .send({ from: '9922113344', text: 'HI' });
    expect(noHeader.status).toBe(401);
    expect(noHeader.body.error).toBe('unauthorized');
    const badHeader = await request(app)
      .post('/api/whatsapp/webhook')
      .set('x-internal-secret', 'wrong')
      .send({ from: '9922113344', text: 'HI' });
    expect(badHeader.status).toBe(401);
    // Correct secret passes auth; empty text then fails validation (400, not 401).
    const goodHeader = await request(app)
      .post('/api/whatsapp/webhook')
      .set('x-internal-secret', 'tool-secret-1')
      .send({ from: '9922113344', text: '' });
    expect(goodHeader.status).toBe(400);
  });

  it('direct shape is rejected in production even without WA_DIRECT_SECRET', async () => {
    setEnv('NODE_ENV', 'production');
    const r = await request(app)
      .post('/api/whatsapp/webhook')
      .send({ from: '9922113344', text: 'HI' });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('unauthorized');
  });

  it('unsigned meta is rejected in production even without app secret', async () => {
    setEnv('NODE_ENV', 'production');
    const r = await request(app).post('/api/whatsapp/webhook').send(metaPayload('9922113344'));
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('invalid_signature');
  });
});

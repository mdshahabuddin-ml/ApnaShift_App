// Shared fixtures for tests/regression/* — thin wrappers over the existing
// tests/helpers conventions (driverStatus auto-OTP on delivered). No
// existing helper file is edited.
import { expect } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../../../src/app.js';
import { driverStatus } from '../../helpers/trip.js';

let phoneSeq = 9970000000;

export function nextPhone() {
  phoneSeq += 1;
  return String(phoneSeq);
}

export function bookingPayload(over = {}) {
  return {
    pickup: { address: '12 MG Road, Indore', lat: 22.7196, lng: 75.8577 },
    drop: { address: '45 AB Road, Indore', lat: 22.7296, lng: 75.8677 },
    vehicle_type: 'mini_truck',
    helper_needed: false,
    item_description: 'samaan',
    ...over,
  };
}

export function createJourney(client) {
  async function makeUser(phone) {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Regression User', phone, password: 'password123' });
    expect(res.status).toBe(201);
    return res.body;
  }

  async function createVerifiedDriver(phone, vehicle = 'mini_truck') {
    const res = await request(app).post('/api/drivers/register').send({
      name: 'Regression Driver',
      phone,
      password: 'password123',
      vehicle_type: vehicle,
      vehicle_number: `RG${phone.slice(-8)}`,
    });
    expect(res.status).toBe(201);
    await client.query('UPDATE drivers SET is_verified = TRUE WHERE phone = $1', [phone]);
    const idRow = await client.query('SELECT id FROM drivers WHERE phone = $1', [phone]);
    expect(idRow.rowCount).toBe(1);
    return { token: res.body.token, id: idRow.rows[0].id };
  }

  async function createAdmin(phone, role = 'admin') {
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

  async function createBooking(token, over = {}) {
    const res = await request(app)
      .post('/api/bookings')
      .set('Authorization', `Bearer ${token}`)
      .send(bookingPayload(over));
    expect(res.status).toBe(201);
    return res.body.booking;
  }

  async function acceptBooking(driverToken, bookingId) {
    const res = await request(app)
      .patch(`/api/driver/bookings/${bookingId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`);
    expect(res.status).toBe(200);
    return res.body;
  }

  async function advance(driverToken, bookingId, status, userToken) {
    const res = await driverStatus(driverToken, bookingId, status, userToken);
    expect(res.status).toBe(200);
    return res.body;
  }

  async function acceptAndDeliver(userToken, driverToken, bookingId) {
    await acceptBooking(driverToken, bookingId);
    for (const status of ['arrived', 'in_transit', 'delivered']) {
      await advance(driverToken, bookingId, status, userToken);
    }
  }

  async function fetchOtp(userToken, bookingId) {
    const res = await request(app)
      .get(`/api/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(res.status).toBe(200);
    return res.body.booking.delivery_otp;
  }

  async function bookingRow(bookingId) {
    const found = await client.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
    expect(found.rowCount).toBe(1);
    return found.rows[0];
  }

  async function paymentByBooking(bookingId) {
    const found = await client.query('SELECT * FROM payments WHERE booking_id = $1', [bookingId]);
    expect(found.rowCount).toBe(1);
    return found.rows[0];
  }

  async function generateSettlementPeriod(adminToken, driverId) {
    const res = await request(app)
      .post('/api/admin/settlement-periods/generate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ driver_id: driverId });
    expect(res.status).toBe(200);
    return res.body;
  }

  return {
    makeUser,
    createVerifiedDriver,
    createAdmin,
    createBooking,
    acceptBooking,
    advance,
    acceptAndDeliver,
    fetchOtp,
    bookingRow,
    paymentByBooking,
    generateSettlementPeriod,
  };
}

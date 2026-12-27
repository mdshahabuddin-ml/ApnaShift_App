// Shared trip-advance helper for delivery-OTP enforcement.
//
// PATCH /api/driver/bookings/:id/status refuses status='delivered' unless the
// body carries the 6-digit delivery OTP (routes/driver.js + services/deliveryOtp.js).
// That code is only visible to the booking's OWN customer through
// GET /api/bookings/:id while the trip is 'in_transit', so every test that walks
// a trip to 'delivered' must fetch it with the owner's user token first.
//
// Pattern (same as tests/bookings.test.js and tests/delivery-otp.test.js):
//   arrived -> in_transit -> [fetch otp as customer] -> delivered + otp
import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';

// Customer-view code for an in_transit booking (re-mints if missing/expired/locked).
export async function deliveryOtp(userToken, bookingId) {
  expect(userToken, 'deliveryOtp needs the booking owner user token').toBeTruthy();
  const res = await request(app)
    .get(`/api/bookings/${bookingId}`)
    .set('Authorization', `Bearer ${userToken}`);
  expect(res.status).toBe(200);
  const otp = res.body.booking.delivery_otp;
  expect(otp).toMatch(/^\d{6}$/);
  return otp;
}

// PATCH driver status; attaches the OTP automatically when delivering.
// Returns the supertest response so callers can assert on .status / .body.
export async function driverStatus(driverToken, bookingId, status, userToken) {
  const body = { status };
  if (status === 'delivered') body.otp = await deliveryOtp(userToken, bookingId);
  return request(app)
    .patch(`/api/driver/bookings/${bookingId}/status`)
    .set('Authorization', `Bearer ${driverToken}`)
    .send(body);
}

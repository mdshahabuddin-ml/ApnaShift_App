// Delivery verification OTP — the assigned driver completes a delivery only
// with the 6-digit code the customer sees in-app (booking detail/tracking)
// while the trip is in_transit.
//
// Design: a random 128-bit secret is stored per booking; the visible 6-digit
// code is HMAC(pepper, secret) — deterministic, so the customer can re-read
// the SAME code on every screen refresh (polling never invalidates it), and
// the server never stores the plain code. Verification re-derives and
// compares timing-safely. 5 wrong tries locks the code until the customer
// (or in_transit re-entry) mints a fresh secret. A NULL secret (legacy
// pre-migration trip) skips verification — no code ever existed for it.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { query } from '../db.js';

export const DELIVERY_OTP_TTL_MS = 8 * 60 * 60 * 1000; // 8 h (trip-length)
export const DELIVERY_OTP_MAX_ATTEMPTS = 5;

function pepper() {
  return process.env.OTP_PEPPER ?? config.jwtSecret ?? 'dev-only-pepper';
}

// 6-digit code derived from the stored secret (never stored plain).
function deriveCode(secret) {
  const h = crypto.createHmac('sha256', pepper()).update(`delivery:${secret}`).digest('hex');
  // 100000-999999 — no leading zero, easy to read aloud.
  return String(100000 + (parseInt(h.slice(0, 8), 16) % 900000));
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// q = pooled-client query (transaction) or the shared query fn.
// Returns the plain 6-digit code to show the customer (derived, not stored).
export async function mintDeliveryOtp(q, bookingId) {
  const secret = crypto.randomBytes(16).toString('hex');
  const expires = new Date(Date.now() + DELIVERY_OTP_TTL_MS);
  await q(
    `UPDATE bookings
        SET delivery_otp_secret = $1, delivery_otp_expires = $2, delivery_otp_attempts = 0
      WHERE id = $3`,
    [secret, expires, bookingId],
  );
  return deriveCode(secret);
}

// Current visible code for the customer, or null when none/expired/locked.
// Read-only — never re-mints (mint happens at in_transit and on expiry).
export function currentDeliveryOtp(row) {
  if (!row?.delivery_otp_secret) return null;
  const expiresMs = row.delivery_otp_expires
    ? new Date(row.delivery_otp_expires).getTime()
    : 0;
  if (expiresMs < Date.now()) return null;
  if ((row.delivery_otp_attempts ?? 0) >= DELIVERY_OTP_MAX_ATTEMPTS) return null;
  return deriveCode(row.delivery_otp_secret);
}

// Verify inside the delivery transaction. Returns null when OK, else an
// error code: delivery_otp_required | otp_invalid | otp_expired | otp_locked.
export async function assertDeliveryOtp(client, bookingId, providedOtp) {
  const r = await client.query(
    'SELECT delivery_otp_secret, delivery_otp_expires, delivery_otp_attempts FROM bookings WHERE id = $1',
    [bookingId],
  );
  const row = r.rows[0];
  if (!row || !row.delivery_otp_secret) return null; // legacy trip — no code exists
  if ((row.delivery_otp_attempts ?? 0) >= DELIVERY_OTP_MAX_ATTEMPTS) {
    return 'otp_locked';
  }
  const expiresMs = row.delivery_otp_expires
    ? new Date(row.delivery_otp_expires).getTime()
    : 0;
  if (expiresMs < Date.now()) return 'otp_expired';
  const code = String(providedOtp ?? '').trim();
  if (!code) return 'delivery_otp_required';
  if (!safeEqual(code, deriveCode(row.delivery_otp_secret))) {
    // Use the same transaction client so it commits/rollbacks with the txn.
    await client.query(
      'UPDATE bookings SET delivery_otp_attempts = delivery_otp_attempts + 1 WHERE id = $1',
      [bookingId],
    );
    return 'otp_invalid';
  }
  return null;
}

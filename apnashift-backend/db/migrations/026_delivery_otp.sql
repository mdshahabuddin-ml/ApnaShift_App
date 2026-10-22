-- Migration 026 (PostgreSQL): delivery verification OTP.
-- The assigned driver can only complete a delivery with a 6-digit code the
-- customer sees in the app (booking detail / tracking) while the trip is
-- in_transit. A random 128-bit secret is stored per booking; the 6-digit
-- code is derived from it (HMAC with the OTP pepper), so the customer can
-- re-read the same code on every screen refresh (no re-mint churn).
-- NULL secret = legacy trip (created before this migration) — delivery
-- proceeds without verification.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_otp_secret TEXT NULL;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_otp_expires TIMESTAMPTZ NULL;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS delivery_otp_attempts INT NOT NULL DEFAULT 0;

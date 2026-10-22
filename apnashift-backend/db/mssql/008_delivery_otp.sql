-- Migration 008 (MSSQL): delivery verification OTP.
-- Mirrors PostgreSQL db/migrations/026_delivery_otp.sql. Random 128-bit
-- secret per booking; the 6-digit code is derived (HMAC + pepper) so the
-- customer can re-read the same code on every refresh. NULL secret =
-- legacy trip (pre-migration) — delivery proceeds without verification.
-- Guarded: re-run safe, never destructive.
IF COL_LENGTH('bookings', 'delivery_otp_secret') IS NULL
  ALTER TABLE bookings ADD delivery_otp_secret NVARCHAR(128) NULL;
IF COL_LENGTH('bookings', 'delivery_otp_expires') IS NULL
  ALTER TABLE bookings ADD delivery_otp_expires DATETIME2 NULL;
IF COL_LENGTH('bookings', 'delivery_otp_attempts') IS NULL
  ALTER TABLE bookings ADD delivery_otp_attempts INT NOT NULL
    CONSTRAINT bookings_delivery_otp_attempts_df DEFAULT 0;
GO

-- Migration 028 (PG parity of db/mssql/015): itemized price breakdown stored
-- with each booking (pricing engine v3). Additive, NULL for older rows.
-- Idempotent: migrate.js re-runs files.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS price_breakdown JSONB;

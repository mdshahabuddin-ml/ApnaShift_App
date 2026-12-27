-- Migration 032 (PG): Phase 2 passenger rides parity with db/mssql/018.
-- CI truncates ride_offers/rides/driver_presence (tests/helpers/db.js want
-- list), but the tables only existed on MSSQL. Dialect translation of 018:
-- UNIQUEIDENTIFIER->UUID, NVARCHAR->VARCHAR, DATETIME2->TIMESTAMPTZ,
-- FLOAT->DOUBLE PRECISION, BIT->BOOLEAN, NEWID()->gen_random_uuid().
-- Guarded: re-run safe, never destructive.

CREATE TABLE IF NOT EXISTS rides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  passenger_id UUID NOT NULL REFERENCES users (id),
  driver_id UUID NULL REFERENCES drivers (id),
  status VARCHAR(20) NOT NULL DEFAULT 'searching'
    CHECK (status IN ('searching', 'accepted', 'arrived', 'in_progress', 'completed', 'cancelled')),
  pickup_lat DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  pickup_address VARCHAR(300) NOT NULL CHECK (char_length(pickup_address) BETWEEN 3 AND 300),
  drop_lat DOUBLE PRECISION NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng DOUBLE PRECISION NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  drop_address VARCHAR(300) NOT NULL CHECK (char_length(drop_address) BETWEEN 3 AND 300),
  distance_km DECIMAL(8, 2) NULL CHECK (distance_km IS NULL OR (distance_km > 0 AND distance_km <= 500)),
  fare_estimate DECIMAL(10, 2) NULL CHECK (fare_estimate IS NULL OR fare_estimate >= 0),
  fare_final DECIMAL(10, 2) NULL CHECK (fare_final IS NULL OR fare_final >= 0),
  cancel_reason VARCHAR(20) NULL CHECK (cancel_reason IS NULL OR cancel_reason IN (
    'wrong_pickup', 'wrong_drop', 'changed_plan', 'duplicate', 'driver_issue', 'no_driver', 'other')),
  cancelled_by VARCHAR(10) NULL CHECK (cancelled_by IS NULL OR cancelled_by IN ('passenger', 'driver', 'admin', 'system')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL
);

-- One open ride per passenger (searching/accepted/arrived/in_progress).
CREATE UNIQUE INDEX IF NOT EXISTS uq_rides_open_passenger ON rides (passenger_id)
  WHERE status IN ('searching', 'accepted', 'arrived', 'in_progress');
CREATE INDEX IF NOT EXISTS idx_rides_status_created ON rides (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rides_driver ON rides (driver_id, status);

CREATE TABLE IF NOT EXISTS driver_presence (
  driver_id UUID PRIMARY KEY REFERENCES drivers (id),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  lat DOUBLE PRECISION NULL CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NULL CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ride_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ride_id UUID NOT NULL REFERENCES rides (id) ON DELETE CASCADE,
  driver_id UUID NOT NULL REFERENCES drivers (id),
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_ride_offers UNIQUE (ride_id, driver_id)
);
CREATE INDEX IF NOT EXISTS idx_ride_offers_driver_status
  ON ride_offers (driver_id, status, offered_at DESC);
CREATE INDEX IF NOT EXISTS idx_ride_offers_ride ON ride_offers (ride_id, status);

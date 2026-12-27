-- Phase 2: passenger rides (separate from goods bookings).
--   rides          — one passenger ride (searching -> accepted -> ... -> completed)
--   driver_presence — online/offline + last GPS for nearest-driver matching
--   ride_offers    — per-driver offer (pending/accepted/declined/expired)
-- Run: npm run db:migrate:mssql (apnashift-backend)

-- Rides -------------------------------------------------------------------
IF OBJECT_ID('rides', 'U') IS NULL
CREATE TABLE rides (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  passenger_id UNIQUEIDENTIFIER NOT NULL REFERENCES users (id),
  driver_id UNIQUEIDENTIFIER NULL REFERENCES drivers (id),
  status NVARCHAR(20) NOT NULL DEFAULT 'searching'
    CHECK (status IN ('searching', 'accepted', 'arrived', 'in_progress', 'completed', 'cancelled')),
  pickup_lat FLOAT NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng FLOAT NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  pickup_address NVARCHAR(300) NOT NULL CHECK (LEN(pickup_address) BETWEEN 3 AND 300),
  drop_lat FLOAT NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng FLOAT NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  drop_address NVARCHAR(300) NOT NULL CHECK (LEN(drop_address) BETWEEN 3 AND 300),
  distance_km DECIMAL(8, 2) NULL CHECK (distance_km IS NULL OR (distance_km > 0 AND distance_km <= 500)),
  fare_estimate DECIMAL(10, 2) NULL CHECK (fare_estimate IS NULL OR fare_estimate >= 0),
  fare_final DECIMAL(10, 2) NULL CHECK (fare_final IS NULL OR fare_final >= 0),
  cancel_reason NVARCHAR(20) NULL CHECK (cancel_reason IS NULL OR cancel_reason IN (
    'wrong_pickup', 'wrong_drop', 'changed_plan', 'duplicate', 'driver_issue', 'no_driver', 'other')),
  cancelled_by NVARCHAR(10) NULL CHECK (cancelled_by IS NULL OR cancelled_by IN ('passenger', 'driver', 'admin', 'system')),
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  accepted_at DATETIME2 NULL,
  completed_at DATETIME2 NULL,
  cancelled_at DATETIME2 NULL
);
GO

-- One open ride per passenger (searching/accepted/arrived/in_progress).
IF OBJECT_ID('rides', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'uq_rides_open_passenger' AND object_id = OBJECT_ID('rides'))
  CREATE UNIQUE INDEX uq_rides_open_passenger ON rides (passenger_id)
  WHERE status IN ('searching', 'accepted', 'arrived', 'in_progress');
GO

IF OBJECT_ID('rides', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_rides_status_created' AND object_id = OBJECT_ID('rides'))
  CREATE INDEX idx_rides_status_created ON rides (status, created_at DESC);
GO

IF OBJECT_ID('rides', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_rides_driver' AND object_id = OBJECT_ID('rides'))
  CREATE INDEX idx_rides_driver ON rides (driver_id, status);
GO

-- Driver presence (online + last known GPS for matching) -------------------
IF OBJECT_ID('driver_presence', 'U') IS NULL
CREATE TABLE driver_presence (
  driver_id UNIQUEIDENTIFIER PRIMARY KEY REFERENCES drivers (id),
  is_online BIT NOT NULL DEFAULT 0,
  lat FLOAT NULL CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lng FLOAT NULL CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
  last_seen_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO

-- Ride offers (accept/decline MVP) -----------------------------------------
IF OBJECT_ID('ride_offers', 'U') IS NULL
CREATE TABLE ride_offers (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  ride_id UNIQUEIDENTIFIER NOT NULL REFERENCES rides (id) ON DELETE CASCADE,
  driver_id UNIQUEIDENTIFIER NOT NULL REFERENCES drivers (id),
  status NVARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  offered_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  responded_at DATETIME2 NULL,
  CONSTRAINT uq_ride_offers UNIQUE (ride_id, driver_id)
);
GO

IF OBJECT_ID('ride_offers', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_ride_offers_driver_status' AND object_id = OBJECT_ID('ride_offers'))
  CREATE INDEX idx_ride_offers_driver_status ON ride_offers (driver_id, status, offered_at DESC);
GO

IF OBJECT_ID('ride_offers', 'U') IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_ride_offers_ride' AND object_id = OBJECT_ID('ride_offers'))
  CREATE INDEX idx_ride_offers_ride ON ride_offers (ride_id, status);
GO

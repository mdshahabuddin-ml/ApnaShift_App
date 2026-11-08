-- Migration 010 (MSSQL): commission rules engine (Super Admin Control Center).
-- Priority-ordered rules resolve as: driver override (if allowed) > highest
-- priority active rule matching scope (driver > vehicle_type > platform) >
-- legacy platform_settings 'commission'. payments.commission_pct keeps its
-- per-booking snapshot — this engine only affects FUTURE bookings.
-- Guarded: re-run safe, never destructive.
IF OBJECT_ID('commission_rules', 'U') IS NULL
CREATE TABLE commission_rules (
  id INT IDENTITY(1,1) PRIMARY KEY,
  name NVARCHAR(120) NOT NULL CHECK (LEN(name) BETWEEN 2 AND 120),
  scope NVARCHAR(20) NOT NULL CHECK (scope IN ('platform', 'vehicle_type', 'driver')),
  vehicle_type NVARCHAR(20) NULL CHECK (vehicle_type IS NULL OR vehicle_type IN ('Pickup', 'Mini Truck', 'Mini Tractor')),
  driver_id UNIQUEIDENTIFIER NULL REFERENCES drivers (id) ON DELETE CASCADE,
  commission_pct DECIMAL(5, 2) NOT NULL CHECK (commission_pct >= 0 AND commission_pct <= 100),
  priority INT NOT NULL DEFAULT 100 CHECK (priority >= 0 AND priority <= 1000),
  effective_from DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  effective_to DATETIME2 NULL,
  status NVARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'expired')),
  notes NVARCHAR(500) NULL,
  created_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT commission_rules_scope_ck CHECK (
    (scope = 'platform' AND vehicle_type IS NULL AND driver_id IS NULL)
    OR (scope = 'vehicle_type' AND vehicle_type IS NOT NULL AND driver_id IS NULL)
    OR (scope = 'driver' AND driver_id IS NOT NULL AND vehicle_type IS NULL)
  ),
  CONSTRAINT commission_rules_window_ck CHECK (effective_to IS NULL OR effective_to > effective_from)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_commission_rules_active')
  CREATE INDEX idx_commission_rules_active ON commission_rules (status, priority DESC, effective_from DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_commission_rules_driver')
  CREATE INDEX idx_commission_rules_driver ON commission_rules (driver_id) WHERE driver_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_commission_rules_vehicle')
  CREATE INDEX idx_commission_rules_vehicle ON commission_rules (vehicle_type) WHERE vehicle_type IS NOT NULL;
GO

-- Per-driver commission profile: the explicit override row the control
-- center edits. commission.allow_driver_override decides whether the
-- resolver honours it; NULL pct = no override (fall through to rules).
IF OBJECT_ID('driver_commission_profiles', 'U') IS NULL
CREATE TABLE driver_commission_profiles (
  driver_id UNIQUEIDENTIFIER PRIMARY KEY REFERENCES drivers (id) ON DELETE CASCADE,
  commission_pct DECIMAL(5, 2) NULL CHECK (commission_pct IS NULL OR (commission_pct >= 0 AND commission_pct <= 100)),
  reason NVARCHAR(500) NULL,
  updated_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO

-- 016: System monitoring dashboard — error catalog, activity log, alerts.
-- Additive only (3 new tables). Idempotent: every object is guarded.

-- Error catalog: one row per distinct error (fingerprint = code + route),
-- occurrence count + first/last seen. Written by the central error handler.
IF OBJECT_ID('error_catalog', 'U') IS NULL
CREATE TABLE error_catalog (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  fingerprint NVARCHAR(200) NOT NULL,
  code NVARCHAR(100) NOT NULL,
  message NVARCHAR(500) NOT NULL,
  severity NVARCHAR(10) NOT NULL DEFAULT 'error'
    CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  category NVARCHAR(20) NOT NULL DEFAULT 'server'
    CHECK (category IN ('server', 'database', 'booking', 'payment', 'security', 'validation', 'client')),
  http_status INT NULL,
  last_method NVARCHAR(10) NULL,
  last_path NVARCHAR(300) NULL,
  occurrences BIGINT NOT NULL DEFAULT 1,
  first_seen DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  last_seen DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  status NVARCHAR(15) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged', 'resolved', 'ignored')),
  status_changed_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  status_changed_at DATETIME2 NULL,
  notes NVARCHAR(500) NULL,
  CONSTRAINT UQ_error_catalog_fingerprint UNIQUE (fingerprint)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_error_catalog_status_seen')
  CREATE INDEX idx_error_catalog_status_seen ON error_catalog (status, last_seen DESC);
GO

-- Activity log: who did what, when, from where. Every successful write
-- request (any role) + logins. Append-only.
IF OBJECT_ID('activity_logs', 'U') IS NULL
CREATE TABLE activity_logs (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  actor_type NVARCHAR(12) NOT NULL
    CHECK (actor_type IN ('user', 'driver', 'admin', 'system', 'anonymous')),
  actor_id NVARCHAR(100) NULL,
  actor_role NVARCHAR(30) NULL,
  action NVARCHAR(150) NOT NULL,
  entity NVARCHAR(60) NOT NULL,
  entity_id NVARCHAR(100) NULL,
  method NVARCHAR(10) NULL,
  path NVARCHAR(300) NULL,
  status_code INT NULL,
  ip NVARCHAR(60) NULL,
  user_agent NVARCHAR(300) NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_activity_created')
  CREATE INDEX idx_activity_created ON activity_logs (created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_activity_actor')
  CREATE INDEX idx_activity_actor ON activity_logs (actor_type, actor_id, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_activity_entity')
  CREATE INDEX idx_activity_entity ON activity_logs (entity, entity_id, created_at DESC);
GO

-- Alerts: typed, severity + lifecycle. dedupe_key collapses repeats of an
-- unresolved alert into one row (occurrences++), so admins are notified
-- once per incident, not once per error.
IF OBJECT_ID('system_alerts', 'U') IS NULL
CREATE TABLE system_alerts (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  type NVARCHAR(10) NOT NULL
    CHECK (type IN ('server', 'database', 'booking', 'payment', 'security')),
  severity NVARCHAR(10) NOT NULL DEFAULT 'warning'
    CHECK (severity IN ('info', 'warning', 'critical')),
  status NVARCHAR(15) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged', 'resolved')),
  title NVARCHAR(200) NOT NULL,
  message NVARCHAR(1000) NULL,
  source NVARCHAR(100) NULL,
  dedupe_key NVARCHAR(200) NOT NULL,
  occurrences INT NOT NULL DEFAULT 1,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  last_seen DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  acknowledged_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  acknowledged_at DATETIME2 NULL,
  resolved_by UNIQUEIDENTIFIER NULL,
  resolved_at DATETIME2 NULL
);
GO
-- One unresolved alert per dedupe_key (filtered unique index).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'uq_system_alerts_open_key')
  CREATE UNIQUE INDEX uq_system_alerts_open_key ON system_alerts (dedupe_key)
    WHERE status <> 'resolved';
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_system_alerts_status')
  CREATE INDEX idx_system_alerts_status ON system_alerts (status, type, last_seen DESC);
GO

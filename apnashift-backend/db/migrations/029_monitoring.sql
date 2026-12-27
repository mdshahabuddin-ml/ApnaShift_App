-- Migration 029 (PG parity of db/mssql/016): monitoring dashboard tables —
-- error catalog, activity log, system alerts. Additive + idempotent.
CREATE TABLE IF NOT EXISTS error_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint VARCHAR(200) NOT NULL UNIQUE,
  code VARCHAR(100) NOT NULL,
  message VARCHAR(500) NOT NULL,
  severity VARCHAR(10) NOT NULL DEFAULT 'error'
    CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  category VARCHAR(20) NOT NULL DEFAULT 'server'
    CHECK (category IN ('server', 'database', 'booking', 'payment', 'security', 'validation', 'client')),
  http_status INT,
  last_method VARCHAR(10),
  last_path VARCHAR(300),
  occurrences BIGINT NOT NULL DEFAULT 1,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  status VARCHAR(15) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged', 'resolved', 'ignored')),
  status_changed_by UUID REFERENCES admins (id) ON DELETE SET NULL,
  status_changed_at TIMESTAMPTZ,
  notes VARCHAR(500)
);
CREATE INDEX IF NOT EXISTS idx_error_catalog_status_seen ON error_catalog (status, last_seen DESC);

CREATE TABLE IF NOT EXISTS activity_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type VARCHAR(12) NOT NULL
    CHECK (actor_type IN ('user', 'driver', 'admin', 'system', 'anonymous')),
  actor_id VARCHAR(100),
  actor_role VARCHAR(30),
  action VARCHAR(150) NOT NULL,
  entity VARCHAR(60) NOT NULL,
  entity_id VARCHAR(100),
  method VARCHAR(10),
  path VARCHAR(300),
  status_code INT,
  ip VARCHAR(60),
  user_agent VARCHAR(300),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_actor ON activity_logs (actor_type, actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_entity ON activity_logs (entity, entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS system_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(10) NOT NULL
    CHECK (type IN ('server', 'database', 'booking', 'payment', 'security')),
  severity VARCHAR(10) NOT NULL DEFAULT 'warning'
    CHECK (severity IN ('info', 'warning', 'critical')),
  status VARCHAR(15) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'acknowledged', 'resolved')),
  title VARCHAR(200) NOT NULL,
  message VARCHAR(1000),
  source VARCHAR(100),
  dedupe_key VARCHAR(200) NOT NULL,
  occurrences INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_by UUID REFERENCES admins (id),
  acknowledged_at TIMESTAMPTZ,
  resolved_by UUID,
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_system_alerts_open_key ON system_alerts (dedupe_key)
  WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS idx_system_alerts_status ON system_alerts (status, type, last_seen DESC);

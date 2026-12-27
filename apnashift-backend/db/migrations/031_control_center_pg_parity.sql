-- Migration 031 (PG): Super Admin Control Center parity with db/mssql/009-013.
-- CI runs schema.sql -> db/migrations/*.sql on ephemeral Postgres; the
-- control-center tables shipped MSSQL-only (009-013), so CI failed on missing
-- relations (settlement_approvals et al). Dialect translation:
--   UNIQUEIDENTIFIER->UUID, NVARCHAR->VARCHAR/TEXT, DATETIME2->TIMESTAMPTZ,
--   IDENTITY->SERIAL, BIT->BOOLEAN, SYSUTCDATETIME()->now(), NEWID()->
--   gen_random_uuid(), MSSQL updated_at triggers -> schema.sql set_updated_at().
-- Guarded: re-run safe, never destructive (IF NOT EXISTS / ON CONFLICT).

-- 009: typed key/value settings registry + append-only history ---------------
CREATE TABLE IF NOT EXISTS admin_settings (
  key VARCHAR(100) PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 100),
  value TEXT NOT NULL,
  value_type VARCHAR(20) NOT NULL DEFAULT 'string'
    CHECK (value_type IN ('string', 'number', 'boolean', 'json')),
  category VARCHAR(40) NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'finance', 'settlement', 'commission', 'reconciliation', 'notifications', 'security', 'pricing')),
  description VARCHAR(500) NULL,
  updated_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_settings_category ON admin_settings (category);

CREATE TABLE IF NOT EXISTS admin_settings_history (
  id SERIAL PRIMARY KEY,
  setting_key VARCHAR(100) NOT NULL,
  old_value TEXT NULL,
  new_value TEXT NOT NULL,
  changed_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_settings_history_key
  ON admin_settings_history (setting_key, created_at DESC);

INSERT INTO admin_settings (key, value, value_type, category, description) VALUES
  ('settlement.auto_approve_threshold_paise', '0', 'number', 'settlement',
   'Payouts at/under this many paise settle without a second approval (0 = every payout needs approval).'),
  ('settlement.default_method', 'upi', 'string', 'settlement',
   'Default payout method: upi, bank_transfer, or cash.'),
  ('commission.allow_driver_override', 'true', 'boolean', 'commission',
   'When true, driver-level commission profiles beat vehicle/platform rules.'),
  ('reconciliation.tolerance_paise', '0', 'number', 'reconciliation',
   'Absolute per-item variance (paise) still reported as matched.'),
  ('adjustment.require_approval_above_paise', '0', 'number', 'finance',
   'Payment adjustments whose absolute delta exceeds this need approval (0 = never).'),
  ('notifications.settlement_reminder_enabled', 'false', 'boolean', 'notifications',
   'Master switch for settlement due reminders (templates in notification_templates).')
ON CONFLICT (key) DO NOTHING;

-- 010: priority-ordered commission rules + per-driver override profiles ------
CREATE TABLE IF NOT EXISTS commission_rules (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  scope VARCHAR(20) NOT NULL CHECK (scope IN ('platform', 'vehicle_type', 'driver')),
  vehicle_type VARCHAR(20) NULL CHECK (vehicle_type IS NULL OR vehicle_type IN ('Pickup', 'Mini Truck', 'Mini Tractor')),
  driver_id UUID NULL REFERENCES drivers (id) ON DELETE CASCADE,
  commission_pct DECIMAL(5, 2) NOT NULL CHECK (commission_pct >= 0 AND commission_pct <= 100),
  priority INT NOT NULL DEFAULT 100 CHECK (priority >= 0 AND priority <= 1000),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'expired')),
  notes VARCHAR(500) NULL,
  created_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT commission_rules_scope_ck CHECK (
    (scope = 'platform' AND vehicle_type IS NULL AND driver_id IS NULL)
    OR (scope = 'vehicle_type' AND vehicle_type IS NOT NULL AND driver_id IS NULL)
    OR (scope = 'driver' AND driver_id IS NOT NULL AND vehicle_type IS NULL)
  ),
  CONSTRAINT commission_rules_window_ck CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX IF NOT EXISTS idx_commission_rules_active
  ON commission_rules (status, priority DESC, effective_from DESC);
CREATE INDEX IF NOT EXISTS idx_commission_rules_driver
  ON commission_rules (driver_id) WHERE driver_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_commission_rules_vehicle
  ON commission_rules (vehicle_type) WHERE vehicle_type IS NOT NULL;

CREATE TABLE IF NOT EXISTS driver_commission_profiles (
  driver_id UUID PRIMARY KEY REFERENCES drivers (id) ON DELETE CASCADE,
  commission_pct DECIMAL(5, 2) NULL CHECK (commission_pct IS NULL OR (commission_pct >= 0 AND commission_pct <= 100)),
  reason VARCHAR(500) NULL,
  updated_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 011: maker-checker approval workflow + payout lifecycle --------------------
CREATE TABLE IF NOT EXISTS settlement_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type VARCHAR(30) NOT NULL
    CHECK (entity_type IN ('payout', 'payment_adjustment', 'commission_rule', 'commission_profile', 'admin_setting')),
  entity_id VARCHAR(100) NULL,
  action VARCHAR(40) NOT NULL CHECK (char_length(action) BETWEEN 2 AND 40),
  payload TEXT NOT NULL DEFAULT '{}',
  amount_paise BIGINT NULL CHECK (amount_paise IS NULL OR amount_paise >= 0),
  driver_id UUID NULL REFERENCES drivers (id),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'applied')),
  requested_by UUID NULL REFERENCES admins (id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by UUID NULL REFERENCES admins (id),
  reviewed_at TIMESTAMPTZ NULL,
  review_note VARCHAR(500) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT approvals_review_ck CHECK (
    (status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (status <> 'pending')
  ),
  CONSTRAINT approvals_reviewer_ck CHECK (reviewed_by IS NULL OR reviewed_by <> requested_by)
);
CREATE INDEX IF NOT EXISTS idx_approvals_status_time
  ON settlement_approvals (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_driver
  ON settlement_approvals (driver_id) WHERE driver_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_approvals_requester
  ON settlement_approvals (requested_by, created_at DESC);

CREATE TABLE IF NOT EXISTS payout_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id UUID NOT NULL REFERENCES drivers (id),
  settlement_period_id UUID NULL REFERENCES settlement_periods (id),
  approval_id UUID NULL REFERENCES settlement_approvals (id),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  method VARCHAR(20) NOT NULL DEFAULT 'upi' CHECK (method IN ('upi', 'bank_transfer', 'cash')),
  status VARCHAR(20) NOT NULL DEFAULT 'initiated'
    CHECK (status IN ('initiated', 'pending_approval', 'approved', 'submitted', 'processing', 'completed', 'failed', 'cancelled')),
  reference_no VARCHAR(100) NULL,
  settlement_id UUID NULL REFERENCES settlements (id),
  failure_reason VARCHAR(500) NULL,
  initiated_by UUID NULL REFERENCES admins (id),
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payout_complete_ck CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT payout_reference_uq UNIQUE (reference_no)
);
CREATE INDEX IF NOT EXISTS idx_payout_driver_time
  ON payout_transactions (driver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payout_status_time
  ON payout_transactions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payout_period
  ON payout_transactions (settlement_period_id) WHERE settlement_period_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_payout_updated_at ON payout_transactions;
CREATE TRIGGER trg_payout_updated_at
  BEFORE UPDATE ON payout_transactions
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- 012: reconciliation runs (expected vs actual) + per-payment variance ------
CREATE TABLE IF NOT EXISTS payment_reconciliation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source VARCHAR(20) NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'bank_statement', 'upi_statement', 'gateway_report')),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_review', 'matched', 'discrepancy', 'closed')),
  expected_paise BIGINT NOT NULL DEFAULT 0 CHECK (expected_paise >= 0),
  actual_paise BIGINT NOT NULL DEFAULT 0 CHECK (actual_paise >= 0),
  variance_paise BIGINT NOT NULL DEFAULT 0,
  tolerance_paise BIGINT NOT NULL DEFAULT 0 CHECK (tolerance_paise >= 0),
  notes VARCHAR(1000) NULL,
  created_by UUID NULL REFERENCES admins (id),
  closed_by UUID NULL REFERENCES admins (id),
  closed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_period_ck CHECK (period_end >= period_start),
  CONSTRAINT recon_closed_ck CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_recon_status_time
  ON payment_reconciliation (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recon_period
  ON payment_reconciliation (period_start, period_end);

DROP TRIGGER IF EXISTS trg_recon_updated_at ON payment_reconciliation;
CREATE TRIGGER trg_recon_updated_at
  BEFORE UPDATE ON payment_reconciliation
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS reconciliation_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reconciliation_id UUID NOT NULL REFERENCES payment_reconciliation (id) ON DELETE CASCADE,
  payment_id UUID NULL REFERENCES payments (id),
  ref_type VARCHAR(20) NOT NULL DEFAULT 'payment'
    CHECK (ref_type IN ('payment', 'payout', 'external')),
  ref_note VARCHAR(200) NULL,
  expected_paise BIGINT NOT NULL DEFAULT 0 CHECK (expected_paise >= 0),
  actual_paise BIGINT NOT NULL DEFAULT 0 CHECK (actual_paise >= 0),
  variance_paise BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'matched'
    CHECK (status IN ('matched', 'unmatched', 'missing_in_actual', 'missing_in_expected', 'resolved')),
  notes VARCHAR(500) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_item_variance_ck CHECK (variance_paise = actual_paise - expected_paise)
);
CREATE INDEX IF NOT EXISTS idx_recon_items_run ON reconciliation_items (reconciliation_id);
CREATE INDEX IF NOT EXISTS idx_recon_items_payment
  ON reconciliation_items (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recon_items_status ON reconciliation_items (reconciliation_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS recon_items_run_payment_uq
  ON reconciliation_items (reconciliation_id, payment_id) WHERE payment_id IS NOT NULL;

-- 013: granular RBAC, control-center audit log, notification templates -------
CREATE TABLE IF NOT EXISTS admin_roles (
  id SERIAL PRIMARY KEY,
  name VARCHAR(40) NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 2 AND 40),
  description VARCHAR(300) NULL,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_permissions (
  role_id INT NOT NULL REFERENCES admin_roles (id) ON DELETE CASCADE,
  permission VARCHAR(80) NOT NULL CHECK (char_length(permission) BETWEEN 2 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, permission)
);
CREATE INDEX IF NOT EXISTS idx_admin_permissions_permission ON admin_permissions (permission);

CREATE TABLE IF NOT EXISTS admin_role_members (
  admin_id UUID NOT NULL REFERENCES admins (id) ON DELETE CASCADE,
  role_id INT NOT NULL REFERENCES admin_roles (id) ON DELETE CASCADE,
  granted_by UUID NULL REFERENCES admins (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_admin_role_members_role ON admin_role_members (role_id);

INSERT INTO admin_roles (name, description, is_system) VALUES
  ('finance_manager', 'Reads ledger/reports, creates adjustments and payouts, cannot approve own requests.', TRUE),
  ('support_agent', 'Customer/driver lookup and booking views only — no money endpoints.', TRUE),
  ('ops_manager', 'Driver verification, assignment, settlements view + dispute resolution.', TRUE)
ON CONFLICT (name) DO NOTHING;

INSERT INTO admin_permissions (role_id, permission)
SELECT r.id, v.permission
FROM admin_roles r
CROSS JOIN (VALUES
  ('ledger.read'), ('reports.read'), ('adjustment.create'), ('payout.initiate'),
  ('settlement.view'), ('reconciliation.manage'), ('settings.read')
) AS v(permission)
WHERE r.name = 'finance_manager'
ON CONFLICT (role_id, permission) DO NOTHING;

INSERT INTO admin_permissions (role_id, permission)
SELECT r.id, v.permission
FROM admin_roles r
CROSS JOIN (VALUES ('reports.read'), ('settings.read')) AS v(permission)
WHERE r.name = 'support_agent'
ON CONFLICT (role_id, permission) DO NOTHING;

INSERT INTO admin_permissions (role_id, permission)
SELECT r.id, v.permission
FROM admin_roles r
CROSS JOIN (VALUES
  ('settlement.view'), ('settlement.dispute'), ('reports.read'), ('ledger.read')
) AS v(permission)
WHERE r.name = 'ops_manager'
ON CONFLICT (role_id, permission) DO NOTHING;

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  entity VARCHAR(60) NOT NULL,
  entity_id VARCHAR(100) NULL,
  before_json TEXT NULL,
  after_json TEXT NULL,
  reason VARCHAR(500) NULL,
  ip VARCHAR(60) NULL,
  user_agent VARCHAR(300) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_admin_time
  ON admin_audit_logs (admin_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_entity
  ON admin_audit_logs (entity, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_action_time
  ON admin_audit_logs (action, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_templates (
  id SERIAL PRIMARY KEY,
  key VARCHAR(80) NOT NULL CHECK (char_length(key) BETWEEN 2 AND 80),
  channel VARCHAR(20) NOT NULL DEFAULT 'push'
    CHECK (channel IN ('push', 'sms', 'whatsapp', 'email')),
  title VARCHAR(200) NULL,
  body VARCHAR(2000) NOT NULL CHECK (char_length(body) BETWEEN 2 AND 2000),
  locale VARCHAR(10) NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'hi')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by UUID NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_templates_key_locale_uq
  ON notification_templates (key, locale);

INSERT INTO notification_templates (key, channel, title, body, locale) VALUES
  ('payout.completed', 'push', 'Payout sent',
   'Hi {{driver_name}}, your payout of Rs {{amount}} for week {{week}} has been sent (ref {{reference}}).', 'en'),
  ('settlement.due', 'push', 'Settlement due',
   'Hi {{driver_name}}, Rs {{amount}} for week {{week}} is due. Please complete the payout.', 'en'),
  ('payout.failed', 'push', 'Payout failed',
   'Hi {{driver_name}}, your payout of Rs {{amount}} failed ({{reason}}). Support will contact you.', 'en'),
  ('adjustment.applied', 'push', 'Payment adjusted',
   'Payment {{payment_id}} was adjusted by Rs {{delta}}. Reason: {{reason}}.', 'en'),
  ('settlement.due', 'push', 'Settlement due',
   '{{driver_name}} ji, week {{week}} ka Rs {{amount}} baaki hai. Kripya payout pura karein.', 'hi')
ON CONFLICT (key, locale) DO NOTHING;

-- 014 (notifications booking-less settlement_due) is already covered by
-- db/migrations/027_settlement_notifications.sql — nothing to do here.

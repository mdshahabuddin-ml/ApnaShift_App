-- Migration 009 (MSSQL): admin settings center (Super Admin Control Center).
-- Typed key/value settings + append-only change history. Existing
-- platform_settings (commission) stays untouched — this table carries the
-- NEW control-center settings only. Values are stored as JSON text so
-- number/boolean/json types round-trip exactly (money values: integer paise).
-- Guarded: re-run safe, never destructive.
IF OBJECT_ID('admin_settings', 'U') IS NULL
CREATE TABLE admin_settings (
  [key] NVARCHAR(100) PRIMARY KEY CHECK (LEN([key]) BETWEEN 1 AND 100),
  value NVARCHAR(MAX) NOT NULL,
  value_type NVARCHAR(20) NOT NULL DEFAULT 'string'
    CHECK (value_type IN ('string', 'number', 'boolean', 'json')),
  category NVARCHAR(40) NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'finance', 'settlement', 'commission', 'reconciliation', 'notifications', 'security', 'pricing')),
  description NVARCHAR(500) NULL,
  updated_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_settings_category')
  CREATE INDEX idx_admin_settings_category ON admin_settings (category);
GO

IF OBJECT_ID('admin_settings_history', 'U') IS NULL
CREATE TABLE admin_settings_history (
  id INT IDENTITY(1,1) PRIMARY KEY,
  setting_key NVARCHAR(100) NOT NULL,
  old_value NVARCHAR(MAX) NULL,
  new_value NVARCHAR(MAX) NOT NULL,
  changed_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_settings_history_key')
  CREATE INDEX idx_admin_settings_history_key ON admin_settings_history (setting_key, created_at DESC);
GO

-- Default settings seed (idempotent — only when the key is absent).
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'settlement.auto_approve_threshold_paise')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('settlement.auto_approve_threshold_paise', '0', 'number', 'settlement',
          'Payouts at/under this many paise settle without a second approval (0 = every payout needs approval).');
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'settlement.default_method')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('settlement.default_method', 'upi', 'string', 'settlement',
          'Default payout method: upi, bank_transfer, or cash.');
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'commission.allow_driver_override')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('commission.allow_driver_override', 'true', 'boolean', 'commission',
          'When true, driver-level commission profiles beat vehicle/platform rules.');
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'reconciliation.tolerance_paise')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('reconciliation.tolerance_paise', '0', 'number', 'reconciliation',
          'Absolute per-item variance (paise) still reported as matched.');
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'adjustment.require_approval_above_paise')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('adjustment.require_approval_above_paise', '0', 'number', 'finance',
          'Payment adjustments whose absolute delta exceeds this need approval (0 = never).');
IF NOT EXISTS (SELECT 1 FROM admin_settings WHERE [key] = 'notifications.settlement_reminder_enabled')
  INSERT INTO admin_settings ([key], value, value_type, category, description)
  VALUES ('notifications.settlement_reminder_enabled', 'false', 'boolean', 'notifications',
          'Master switch for settlement due reminders (templates in notification_templates).');
GO

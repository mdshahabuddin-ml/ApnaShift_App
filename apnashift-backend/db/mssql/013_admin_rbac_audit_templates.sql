-- Migration 013 (MSSQL): RBAC roles/permissions, control-center audit log,
-- notification templates (Super Admin Control Center).
-- admins.role (tier: admin/super_admin) stays the auth gate — these tables
-- add GRANULAR permissions on top: an admin may hold extra roles, a role
-- carries permission keys, super_admin always passes. admin_audit_logs is the
-- append-only control-center log with before/after snapshots (audit_logs keeps
-- its existing simpler shape untouched).
-- Guarded: re-run safe, never destructive.
IF OBJECT_ID('admin_roles', 'U') IS NULL
CREATE TABLE admin_roles (
  id INT IDENTITY(1,1) PRIMARY KEY,
  name NVARCHAR(40) NOT NULL UNIQUE CHECK (LEN(name) BETWEEN 2 AND 40),
  description NVARCHAR(300) NULL,
  is_system BIT NOT NULL DEFAULT 0,
  created_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO

IF OBJECT_ID('admin_permissions', 'U') IS NULL
CREATE TABLE admin_permissions (
  role_id INT NOT NULL REFERENCES admin_roles (id) ON DELETE CASCADE,
  permission NVARCHAR(80) NOT NULL CHECK (LEN(permission) BETWEEN 2 AND 80),
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  PRIMARY KEY (role_id, permission)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_permissions_permission')
  CREATE INDEX idx_admin_permissions_permission ON admin_permissions (permission);
GO

-- Extra roles held by an admin (on top of admins.role tier).
IF OBJECT_ID('admin_role_members', 'U') IS NULL
CREATE TABLE admin_role_members (
  admin_id UNIQUEIDENTIFIER NOT NULL REFERENCES admins (id) ON DELETE CASCADE,
  role_id INT NOT NULL REFERENCES admin_roles (id) ON DELETE CASCADE,
  granted_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  PRIMARY KEY (admin_id, role_id)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_role_members_role')
  CREATE INDEX idx_admin_role_members_role ON admin_role_members (role_id);
GO

-- Built-in roles + starter permissions (idempotent).
IF NOT EXISTS (SELECT 1 FROM admin_roles WHERE name = 'finance_manager')
  INSERT INTO admin_roles (name, description, is_system)
  VALUES ('finance_manager', 'Reads ledger/reports, creates adjustments and payouts, cannot approve own requests.', 1);
IF NOT EXISTS (SELECT 1 FROM admin_roles WHERE name = 'support_agent')
  INSERT INTO admin_roles (name, description, is_system)
  VALUES ('support_agent', 'Customer/driver lookup and booking views only — no money endpoints.', 1);
IF NOT EXISTS (SELECT 1 FROM admin_roles WHERE name = 'ops_manager')
  INSERT INTO admin_roles (name, description, is_system)
  VALUES ('ops_manager', 'Driver verification, assignment, settlements view + dispute resolution.', 1);
IF NOT EXISTS (SELECT 1 FROM admin_permissions WHERE role_id = (SELECT id FROM admin_roles WHERE name = 'finance_manager') AND permission = 'ledger.read')
  INSERT INTO admin_permissions (role_id, permission)
  SELECT id, v.permission FROM admin_roles
  CROSS APPLY (VALUES
    ('ledger.read'), ('reports.read'), ('adjustment.create'), ('payout.initiate'),
    ('settlement.view'), ('reconciliation.manage'), ('settings.read')
  ) AS v(permission)
  WHERE name = 'finance_manager';
IF NOT EXISTS (SELECT 1 FROM admin_permissions WHERE role_id = (SELECT id FROM admin_roles WHERE name = 'support_agent') AND permission = 'reports.read')
  INSERT INTO admin_permissions (role_id, permission)
  SELECT id, v.permission FROM admin_roles
  CROSS APPLY (VALUES ('reports.read'), ('settings.read')) AS v(permission)
  WHERE name = 'support_agent';
IF NOT EXISTS (SELECT 1 FROM admin_permissions WHERE role_id = (SELECT id FROM admin_roles WHERE name = 'ops_manager') AND permission = 'settlement.view')
  INSERT INTO admin_permissions (role_id, permission)
  SELECT id, v.permission FROM admin_roles
  CROSS APPLY (VALUES
    ('settlement.view'), ('settlement.dispute'), ('reports.read'), ('ledger.read')
  ) AS v(permission)
  WHERE name = 'ops_manager';
GO

-- Control-center audit log: before/after snapshots + request context.
IF OBJECT_ID('admin_audit_logs', 'U') IS NULL
CREATE TABLE admin_audit_logs (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  admin_id UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  action NVARCHAR(100) NOT NULL,
  entity NVARCHAR(60) NOT NULL,
  entity_id NVARCHAR(100) NULL,
  before_json NVARCHAR(MAX) NULL,
  after_json NVARCHAR(MAX) NULL,
  reason NVARCHAR(500) NULL,
  ip NVARCHAR(60) NULL,
  user_agent NVARCHAR(300) NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_audit_admin_time')
  CREATE INDEX idx_admin_audit_admin_time ON admin_audit_logs (admin_id, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_audit_entity')
  CREATE INDEX idx_admin_audit_entity ON admin_audit_logs (entity, entity_id, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_admin_audit_action_time')
  CREATE INDEX idx_admin_audit_action_time ON admin_audit_logs (action, created_at DESC);
GO

-- Notification templates: editable copy for pushes/SMS/WhatsApp. Placeholders
-- are {tokens} resolved at send time ({{name}}, {{amount}}, {{date}}, ...).
IF OBJECT_ID('notification_templates', 'U') IS NULL
CREATE TABLE notification_templates (
  id INT IDENTITY(1,1) PRIMARY KEY,
  [key] NVARCHAR(80) NOT NULL CHECK (LEN([key]) BETWEEN 2 AND 80),
  channel NVARCHAR(20) NOT NULL DEFAULT 'push'
    CHECK (channel IN ('push', 'sms', 'whatsapp', 'email')),
  title NVARCHAR(200) NULL,
  body NVARCHAR(2000) NOT NULL CHECK (LEN(body) BETWEEN 2 AND 2000),
  locale NVARCHAR(10) NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'hi')),
  is_active BIT NOT NULL DEFAULT 1,
  updated_by UNIQUEIDENTIFIER NULL REFERENCES admins (id) ON DELETE SET NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
GO
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes WHERE name = 'notification_templates_key_locale_uq'
    AND object_id = OBJECT_ID('notification_templates')
)
  CREATE UNIQUE INDEX notification_templates_key_locale_uq ON notification_templates ([key], locale);
GO

-- Default templates (idempotent; only the 'en' locale rows are seeded).
IF NOT EXISTS (SELECT 1 FROM notification_templates WHERE [key] = 'payout.completed' AND locale = 'en')
  INSERT INTO notification_templates ([key], channel, title, body, locale) VALUES
    ('payout.completed', 'push', 'Payout sent',
     'Hi {{driver_name}}, your payout of Rs {{amount}} for week {{week}} has been sent (ref {{reference}}).', 'en');
IF NOT EXISTS (SELECT 1 FROM notification_templates WHERE [key] = 'settlement.due' AND locale = 'en')
  INSERT INTO notification_templates ([key], channel, title, body, locale) VALUES
    ('settlement.due', 'push', 'Settlement due',
     'Hi {{driver_name}}, Rs {{amount}} for week {{week}} is due. Please complete the payout.', 'en');
IF NOT EXISTS (SELECT 1 FROM notification_templates WHERE [key] = 'payout.failed' AND locale = 'en')
  INSERT INTO notification_templates ([key], channel, title, body, locale) VALUES
    ('payout.failed', 'push', 'Payout failed',
     'Hi {{driver_name}}, your payout of Rs {{amount}} failed ({{reason}}). Support will contact you.', 'en');
IF NOT EXISTS (SELECT 1 FROM notification_templates WHERE [key] = 'adjustment.applied' AND locale = 'en')
  INSERT INTO notification_templates ([key], channel, title, body, locale) VALUES
    ('adjustment.applied', 'push', 'Payment adjusted',
     'Payment {{payment_id}} was adjusted by Rs {{delta}}. Reason: {{reason}}.', 'en');
IF NOT EXISTS (SELECT 1 FROM notification_templates WHERE [key] = 'settlement.due' AND locale = 'hi')
  INSERT INTO notification_templates ([key], channel, title, body, locale) VALUES
    ('settlement.due', 'push', 'Settlement due',
     '{{driver_name}} ji, week {{week}} ka Rs {{amount}} baaki hai. Kripya payout pura karein.', 'hi');
GO

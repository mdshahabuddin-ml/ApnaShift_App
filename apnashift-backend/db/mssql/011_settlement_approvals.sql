-- Migration 011 (MSSQL): settlement approval workflow + payout transactions
-- (Super Admin Control Center). Maker-checker: every money-moving request is
-- staged in settlement_approvals, reviewed by a DIFFERENT admin, then applied.
-- payout_transactions tracks payout lifecycle; money truth stays in the
-- existing settlements receipt ledger + settlement_periods FIFO engine.
-- Guarded: re-run safe, never destructive.
IF OBJECT_ID('settlement_approvals', 'U') IS NULL
CREATE TABLE settlement_approvals (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  entity_type NVARCHAR(30) NOT NULL
    CHECK (entity_type IN ('payout', 'payment_adjustment', 'commission_rule', 'commission_profile', 'admin_setting')),
  entity_id NVARCHAR(100) NULL,
  action NVARCHAR(40) NOT NULL CHECK (LEN(action) BETWEEN 2 AND 40),
  payload NVARCHAR(MAX) NOT NULL DEFAULT '{}',
  amount_paise BIGINT NULL CHECK (amount_paise IS NULL OR amount_paise >= 0),
  driver_id UNIQUEIDENTIFIER NULL REFERENCES drivers (id),
  status NVARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'applied')),
  requested_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  requested_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  reviewed_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  reviewed_at DATETIME2 NULL,
  review_note NVARCHAR(500) NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT approvals_review_ck CHECK (
    (status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
    OR (status <> 'pending')
  ),
  CONSTRAINT approvals_reviewer_ck CHECK (reviewed_by IS NULL OR reviewed_by <> requested_by)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_approvals_status_time')
  CREATE INDEX idx_approvals_status_time ON settlement_approvals (status, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_approvals_driver')
  CREATE INDEX idx_approvals_driver ON settlement_approvals (driver_id) WHERE driver_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_approvals_requester')
  CREATE INDEX idx_approvals_requester ON settlement_approvals (requested_by, created_at DESC);
GO

IF OBJECT_ID('payout_transactions', 'U') IS NULL
CREATE TABLE payout_transactions (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  driver_id UNIQUEIDENTIFIER NOT NULL REFERENCES drivers (id),
  settlement_period_id UNIQUEIDENTIFIER NULL REFERENCES settlement_periods (id),
  approval_id UNIQUEIDENTIFIER NULL REFERENCES settlement_approvals (id),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  method NVARCHAR(20) NOT NULL DEFAULT 'upi' CHECK (method IN ('upi', 'bank_transfer', 'cash')),
  status NVARCHAR(20) NOT NULL DEFAULT 'initiated'
    CHECK (status IN ('initiated', 'pending_approval', 'approved', 'submitted', 'processing', 'completed', 'failed', 'cancelled')),
  reference_no NVARCHAR(100) NULL,
  settlement_id UNIQUEIDENTIFIER NULL REFERENCES settlements (id),
  failure_reason NVARCHAR(500) NULL,
  initiated_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  completed_at DATETIME2 NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT payout_complete_ck CHECK (
    CASE WHEN status = 'completed' THEN 1 ELSE 0 END
    = CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END
  ),
  CONSTRAINT payout_reference_uq UNIQUE (reference_no)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_payout_driver_time')
  CREATE INDEX idx_payout_driver_time ON payout_transactions (driver_id, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_payout_status_time')
  CREATE INDEX idx_payout_status_time ON payout_transactions (status, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_payout_period')
  CREATE INDEX idx_payout_period ON payout_transactions (settlement_period_id) WHERE settlement_period_id IS NOT NULL;
GO
IF OBJECT_ID('trg_payout_updated_at', 'TR') IS NOT NULL DROP TRIGGER trg_payout_updated_at;
GO
CREATE TRIGGER trg_payout_updated_at ON payout_transactions AFTER UPDATE AS
BEGIN
  SET NOCOUNT ON;
  IF TRIGGER_NESTLEVEL() > 1 RETURN;
  UPDATE p SET updated_at = SYSUTCDATETIME()
  FROM payout_transactions p JOIN inserted i ON p.id = i.id;
END;
GO

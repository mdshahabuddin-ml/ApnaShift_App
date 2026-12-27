-- Migration 012 (MSSQL): payment reconciliation (Super Admin Control Center).
-- A reconciliation run compares EXPECTED money (payments ledger computed
-- server-side) with ACTUAL money (statement rows an admin uploads/reconciles)
-- over a period; per-payment items carry the variance. All amounts integer
-- paise. Append-only-ish: closed runs are frozen (status gate in app code).
-- Guarded: re-run safe, never destructive.
IF OBJECT_ID('payment_reconciliation', 'U') IS NULL
CREATE TABLE payment_reconciliation (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  source NVARCHAR(20) NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'bank_statement', 'upi_statement', 'gateway_report')),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status NVARCHAR(20) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_review', 'matched', 'discrepancy', 'closed')),
  expected_paise BIGINT NOT NULL DEFAULT 0 CHECK (expected_paise >= 0),
  actual_paise BIGINT NOT NULL DEFAULT 0 CHECK (actual_paise >= 0),
  variance_paise BIGINT NOT NULL DEFAULT 0,
  tolerance_paise BIGINT NOT NULL DEFAULT 0 CHECK (tolerance_paise >= 0),
  notes NVARCHAR(1000) NULL,
  created_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  closed_by UNIQUEIDENTIFIER NULL REFERENCES admins (id),
  closed_at DATETIME2 NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT recon_period_ck CHECK (period_end >= period_start),
  CONSTRAINT recon_closed_ck CHECK (
    CASE WHEN status = 'closed' THEN 1 ELSE 0 END
    = CASE WHEN closed_at IS NOT NULL THEN 1 ELSE 0 END
  )
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_recon_status_time')
  CREATE INDEX idx_recon_status_time ON payment_reconciliation (status, created_at DESC);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_recon_period')
  CREATE INDEX idx_recon_period ON payment_reconciliation (period_start, period_end);
GO
IF OBJECT_ID('trg_recon_updated_at', 'TR') IS NOT NULL DROP TRIGGER trg_recon_updated_at;
GO
CREATE TRIGGER trg_recon_updated_at ON payment_reconciliation AFTER UPDATE AS
BEGIN
  SET NOCOUNT ON;
  IF TRIGGER_NESTLEVEL() > 1 RETURN;
  UPDATE r SET updated_at = SYSUTCDATETIME()
  FROM payment_reconciliation r JOIN inserted i ON r.id = i.id;
END;
GO

IF OBJECT_ID('reconciliation_items', 'U') IS NULL
CREATE TABLE reconciliation_items (
  id UNIQUEIDENTIFIER PRIMARY KEY DEFAULT NEWID(),
  reconciliation_id UNIQUEIDENTIFIER NOT NULL REFERENCES payment_reconciliation (id) ON DELETE CASCADE,
  payment_id UNIQUEIDENTIFIER NULL REFERENCES payments (id),
  ref_type NVARCHAR(20) NOT NULL DEFAULT 'payment'
    CHECK (ref_type IN ('payment', 'payout', 'external')),
  ref_note NVARCHAR(200) NULL,
  expected_paise BIGINT NOT NULL DEFAULT 0 CHECK (expected_paise >= 0),
  actual_paise BIGINT NOT NULL DEFAULT 0 CHECK (actual_paise >= 0),
  variance_paise BIGINT NOT NULL DEFAULT 0,
  status NVARCHAR(20) NOT NULL DEFAULT 'matched'
    CHECK (status IN ('matched', 'unmatched', 'missing_in_actual', 'missing_in_expected', 'resolved')),
  notes NVARCHAR(500) NULL,
  created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
  CONSTRAINT recon_item_variance_ck CHECK (variance_paise = actual_paise - expected_paise)
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_recon_items_run')
  CREATE INDEX idx_recon_items_run ON reconciliation_items (reconciliation_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_recon_items_payment')
  CREATE INDEX idx_recon_items_payment ON reconciliation_items (payment_id) WHERE payment_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_recon_items_status')
  CREATE INDEX idx_recon_items_status ON reconciliation_items (reconciliation_id, status);
GO
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes WHERE name = 'recon_items_run_payment_uq'
    AND object_id = OBJECT_ID('reconciliation_items')
)
  CREATE UNIQUE INDEX recon_items_run_payment_uq
    ON reconciliation_items (reconciliation_id, payment_id) WHERE payment_id IS NOT NULL;
GO

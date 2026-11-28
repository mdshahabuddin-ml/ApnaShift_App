-- 015: Pricing engine v3 — itemized price breakdown stored with each booking.
-- Additive only: one NULLable JSON column. Existing rows keep NULL (pre-v3
-- bookings have no breakdown); nothing is rewritten. Idempotent.
IF OBJECT_ID('bookings', 'U') IS NOT NULL
   AND COL_LENGTH('bookings', 'price_breakdown') IS NULL
  ALTER TABLE bookings ADD price_breakdown NVARCHAR(MAX) NULL;
GO
IF NOT EXISTS (
  SELECT 1 FROM sys.check_constraints
   WHERE parent_object_id = OBJECT_ID('bookings')
     AND name = 'CK_bookings_price_breakdown_json')
  ALTER TABLE bookings ADD CONSTRAINT CK_bookings_price_breakdown_json
    CHECK (price_breakdown IS NULL OR ISJSON(price_breakdown) = 1);
GO
-- admin_settings.category CHECK (009, system-named) gains 'pricing' so the
-- pricing.* registry keys can be saved. Located by content, rebuilt once.
DECLARE @ck NVARCHAR(200);
SELECT @ck = name FROM sys.check_constraints
 WHERE parent_object_id = OBJECT_ID('admin_settings')
   AND definition LIKE '%reconciliation%'
   AND definition NOT LIKE '%pricing%';
IF @ck IS NOT NULL
  EXEC ('ALTER TABLE admin_settings DROP CONSTRAINT [' + @ck + ']');
IF OBJECT_ID('admin_settings', 'U') IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM sys.check_constraints
      WHERE parent_object_id = OBJECT_ID('admin_settings')
        AND definition LIKE '%pricing%')
  ALTER TABLE admin_settings ADD CONSTRAINT CK_admin_settings_category
    CHECK (category IN ('general', 'finance', 'settlement', 'commission',
                        'reconciliation', 'notifications', 'security', 'pricing'));
GO

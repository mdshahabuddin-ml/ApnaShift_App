-- 014: booking-less notifications for Phase L settlement reminders.
-- Relax notifications.booking_id, rebuild the type CHECK (system-named on
-- MSSQL), and replace the dedupe constraint with a FILTERED unique index:
-- SQL Server treats NULLs as equal inside UNIQUE, which would otherwise
-- block the second weekly reminder row for the same driver+type.
-- Idempotent: every step guards on current state; helpers/db.js re-runs the
-- full directory when the booking_id-nullable sentinel fails.
IF OBJECT_ID('notifications', 'U') IS NOT NULL
   AND COLUMNPROPERTY(OBJECT_ID('notifications'), 'booking_id', 'AllowsNull') = 0
  ALTER TABLE notifications ALTER COLUMN booking_id UNIQUEIDENTIFIER NULL;
GO
DECLARE @ck NVARCHAR(200);
SELECT @ck = name FROM sys.check_constraints
 WHERE parent_object_id = OBJECT_ID('notifications')
   AND definition LIKE '%assignment_received%';
IF @ck IS NOT NULL
  EXEC ('ALTER TABLE notifications DROP CONSTRAINT [' + @ck + ']');
IF NOT EXISTS (
  SELECT 1 FROM sys.check_constraints
   WHERE parent_object_id = OBJECT_ID('notifications')
     AND definition LIKE '%settlement_due%')
  ALTER TABLE notifications ADD CONSTRAINT CK_notifications_type_settlement_due
    CHECK (type IN ('booking_created', 'booking_accepted', 'driver_arrived',
                    'trip_started', 'trip_completed', 'booking_cancelled',
                    'assignment_received', 'settlement_due'));
GO
IF EXISTS (SELECT 1 FROM sys.key_constraints
            WHERE parent_object_id = OBJECT_ID('notifications')
              AND name = 'notifications_dedupe_ck')
  ALTER TABLE notifications DROP CONSTRAINT notifications_dedupe_ck;
IF NOT EXISTS (SELECT 1 FROM sys.indexes
                WHERE object_id = OBJECT_ID('notifications')
                  AND name = 'uq_notifications_booking_dedupe')
  CREATE UNIQUE INDEX uq_notifications_booking_dedupe
    ON notifications (booking_id, recipient_role, recipient_id, type)
    WHERE booking_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes
                WHERE object_id = OBJECT_ID('notifications')
                  AND name = 'idx_notif_type_recipient')
  CREATE INDEX idx_notif_type_recipient
    ON notifications (type, recipient_role, recipient_id, created_at DESC);
GO

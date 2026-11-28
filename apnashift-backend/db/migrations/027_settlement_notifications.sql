-- Migration 027: booking-less in-app notifications (Phase L settlement
-- reminders). notifications.booking_id was NOT NULL and the type CHECK only
-- allowed booking events; a settlement_due reminder has no booking row.
-- The dedupe UNIQUE is kept: PG treats NULLs as distinct, so reminder rows
-- bypass it (app-level once-per-week guard lives in settlementReminders.js).
-- Idempotent: migrate.js has no applied-migrations ledger and re-runs files.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'notifications'
       AND column_name = 'booking_id'
       AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE notifications ALTER COLUMN booking_id DROP NOT NULL;
  END IF;
END $$;

-- Rebuild the type CHECK (locate by content: inline CHECK names can vary).
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'notifications'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%assignment_received%'
  LOOP
    EXECUTE 'ALTER TABLE notifications DROP CONSTRAINT ' || quote_ident(c.conname);
  END LOOP;
END $$;

ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (
  'booking_created', 'booking_accepted', 'driver_arrived',
  'trip_started', 'trip_completed', 'booking_cancelled',
  'assignment_received', 'settlement_due'
));

CREATE INDEX IF NOT EXISTS idx_notif_type_recipient
  ON notifications (type, recipient_role, recipient_id, created_at DESC);

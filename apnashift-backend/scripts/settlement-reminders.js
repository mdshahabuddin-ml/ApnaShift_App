// Settlement reminder dispatch (Phase L) — cron-able manual run.
// Usage:
//   npm run reminders:settlement                 # send to outstanding drivers
//   npm run reminders:settlement -- --dry-run    # report only, write nothing
// Reads notifications.settlement_reminder_enabled (off => skipped:setting_off)
// and the settlement.due template; no-ops cleanly when either is missing.
import 'dotenv/config';
import { runSettlementReminders } from '../src/services/settlementReminders.js';

const dryRun = process.argv.includes('--dry-run');
try {
  const result = await runSettlementReminders({ actorId: null, dryRun });
  console.log('[reminders:settlement]', JSON.stringify(result, null, 2));
  process.exit(result.skipped ? 2 : 0);
} catch (err) {
  console.error('[reminders:settlement] fail:', err.message);
  process.exit(1);
}

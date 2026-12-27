// Phase L: settlement-due reminders. Dispatches one in-app notification per
// driver with an outstanding balance, honouring the Phase B master switch
// (notifications.settlement_reminder_enabled) and the Phase K template
// (settlement.due / en — is_active acts as a per-template kill switch).
// Dedupe: one row per driver per settlement week via created_at >= week
// start (the notifications UNIQUE only covers booking-backed rows, and SQL
// Server/PG disagree on NULL dedupe — so the guard lives here, not in the
// schema). Best-effort by contract: a failed row never rejects the run.
import { query } from '../db.js';
import { settingOrDefault, perDriverOutstanding } from './controlCenter.js';
import { weekStartIST, weekRangeUTC, weekEndOf } from './settlements.js';
import { getTemplate, renderTemplate } from './notificationTemplates.js';
import { toPublicNotification, publishRecipient } from './notifyCenter.js';
import { pushToOwner } from './fcm.js';
import { logAuditSafe } from './audit.js';

const TEMPLATE_KEY = 'settlement.due';
const TEMPLATE_LOCALE = 'en';
const REMINDER_TYPE = 'settlement_due';

// 'YYYY-MM-DD (Mon) to YYYY-MM-DD (Sun)' — locale-free, template-safe.
function weekLabel(weekStart) {
  return `${weekStart} to ${weekEndOf(weekStart)}`;
}

export async function runSettlementReminders({ actorId = null, dryRun = false } = {}) {
  const empty = { sent: 0, already: 0, items: [] };

  const enabled = await settingOrDefault('notifications.settlement_reminder_enabled', false);
  if (!enabled) return { ok: true, skipped: 'setting_off', ...empty };

  const template = await getTemplate(TEMPLATE_KEY, TEMPLATE_LOCALE);
  if (!template) return { ok: true, skipped: 'no_template', ...empty };
  if (!template.is_active) return { ok: true, skipped: 'template_disabled', ...empty };

  const weekStart = weekStartIST();
  const { start } = weekRangeUTC(weekStart);
  const label = weekLabel(weekStart);

  const drivers = (await perDriverOutstanding()).filter((d) => d.outstanding_paise > 0);
  const items = [];
  let sent = 0;
  let already = 0;

  for (const d of drivers) {
    const dup = await query(
      `SELECT 1 AS x FROM notifications
        WHERE type = $1 AND recipient_role = 'driver'
          AND recipient_id = $2 AND created_at >= $3`,
      [REMINDER_TYPE, d.driver_id, start],
    );
    if (dup.rowCount > 0) {
      already += 1;
      continue;
    }

    const vars = {
      driver_name: d.driver_name ?? 'Driver',
      amount: String(d.outstanding_rs),
      week: label,
    };
    const title = renderTemplate(template.title, vars) ?? 'Settlement due';
    const body = renderTemplate(template.body, vars) ?? '';
    const data = JSON.stringify({
      kind: 'settlement',
      week_start: weekStart,
      outstanding_paise: d.outstanding_paise,
    });

    if (dryRun) {
      items.push({
        driver_id: d.driver_id,
        driver_name: d.driver_name,
        outstanding_rs: d.outstanding_rs,
        title,
        body,
      });
      continue;
    }

    const res = await query(
      `INSERT INTO notifications (recipient_role, recipient_id, booking_id, type, title, body, data)
       VALUES ('driver', $1, NULL, $2, $3, $4, $5::jsonb)
       RETURNING id, type, title, body, booking_id, read_at, created_at`,
      [d.driver_id, REMINDER_TYPE, title, body, data],
    );
    sent += 1;
    const event = toPublicNotification(res.rows[0]);
    publishRecipient('driver', d.driver_id, 'notification', event);
    // Phase-2 push: best-effort, never blocks, no-ops without FCM_* secrets.
    pushToOwner('driver', d.driver_id, { title, body, data: { kind: 'settlement', week_start: weekStart } }).catch(
      () => {},
    );
    items.push({
      driver_id: d.driver_id,
      driver_name: d.driver_name,
      outstanding_rs: d.outstanding_rs,
      notification_id: event.id,
    });
  }

  if (!dryRun && actorId && sent > 0) {
    await logAuditSafe(actorId, 'reminder.run', 'settlement_reminder', weekStart, {
      sent,
      already,
      week_start: weekStart,
    });
  }
  return { ok: true, dry_run: dryRun, week_start: weekStart, sent, already, items };
}

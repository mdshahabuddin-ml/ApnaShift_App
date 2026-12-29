// Zod schemas for the Super Admin Control Center (Phase C: payout
// calculator; the dashboard takes no input). amount_rs follows the
// settlement convention (rupees at the API, paise in money math). An
// over-outstanding amount is REPORTED by the calculator (advisory), not
// rejected here — hard guards live on the real payout endpoints (Phase D).
import { z } from 'zod';
import { parseBody, parseQuery } from './payments.js';

export const PAYOUT_METHODS = ['upi', 'bank_transfer', 'cash'];

export const payoutCalculateSchema = z.object({
  driver_id: z
    .string({ error: (iss) => iss.input === undefined ? 'Enter driver_id.' : undefined })
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a valid UUID.'),
  amount_rs: z
    .number({ error: (iss) => iss.input === undefined ? undefined : 'amount_rs must be a number.' })
    .positive('amount_rs must be greater than 0.')
    .max(10000000, 'amount_rs must be no more than 10,000,000.')
    .optional(),
  method: z.enum(PAYOUT_METHODS, {
    message: 'method must be upi, bank_transfer, or cash.',
  }).optional(),
  reference_no: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'reference_no must be a string.' })
    .trim()
    .min(2, 'reference_no must be at least 2 characters.')
    .max(100, 'reference_no must be no more than 100 characters.')
    .optional(),
});

// ---------------------------------------------------------- reconciliation

export const RECON_SOURCES = ['manual', 'bank_statement', 'upi_statement', 'gateway_report'];
export const RECON_STATUSES = ['open', 'in_review', 'matched', 'discrepancy', 'closed'];
export const RECON_ITEM_STATUSES = [
  'matched',
  'unmatched',
  'missing_in_actual',
  'missing_in_expected',
  'resolved',
];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, {
  message: 'must be a YYYY-MM-DD date.',
});

// One statement row: matched by payment_id when it falls in the period,
// otherwise it is kept as an external (statement-only) line.
const reconRowShape = z
  .object({
    payment_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'payment_id must be a UUID.').optional(),
    reference: z
      .string({ error: (iss) => iss.input === undefined ? undefined : 'reference must be a string.' })
      .trim()
      .min(1, 'reference must be at least 1 character.')
      .max(100, 'reference must be no more than 100 characters.')
      .optional(),
    amount_rs: z
      .number({ error: (iss) => iss.input === undefined ? undefined : 'amount_rs must be a number.' })
      .positive('amount_rs must be greater than 0.')
      .max(100000000, 'amount_rs must be no more than 100,000,000.'),
  })
  .superRefine((v, ctx) => {
    if (!v.payment_id && !v.reference) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reference'],
        message: 'each row needs a payment_id or a reference.',
      });
    }
  });

export const reconCreateSchema = z
  .object({
    source: z.enum(RECON_SOURCES, {
      message: 'source must be manual, bank_statement, upi_statement, or gateway_report.',
    }),
    period_start: isoDate,
    period_end: isoDate,
    payment_method: z.enum(['cash', 'online', 'upi'], {
      message: 'payment_method must be cash, online, or upi.',
    }).optional(),
    tolerance_paise: z
      .number({ error: (iss) => iss.input === undefined ? undefined : 'tolerance_paise must be a number.' })
      .int('tolerance_paise must be an integer.')
      .min(0, 'tolerance_paise must be at least 0.')
      .max(10000000, 'tolerance_paise must be no more than 10,000,000.')
      .optional(),
    notes: z
      .string({ error: (iss) => iss.input === undefined ? undefined : 'notes must be a string.' })
      .trim()
      .max(1000, 'notes must be no more than 1000 characters.')
      .optional(),
    rows: z
      .array(reconRowShape)
      .min(1, 'Upload at least one statement row.')
      .max(500, 'Upload no more than 500 statement rows at once.'),
  })
  .superRefine((v, ctx) => {
    // Lexicographic YYYY-MM-DD compare is chronological.
    if (v.period_end < v.period_start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['period_end'],
        message: 'period_end must be on or after period_start.',
      });
    }
  });

export const reconListQuerySchema = z.object({
  status: z.enum(RECON_STATUSES, {
    message: 'status must be open, in_review, matched, discrepancy, or closed.',
  }).optional(),
  source: z.enum(RECON_SOURCES, {
    message: 'source must be manual, bank_statement, upi_statement, or gateway_report.',
  }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const reconItemsQuerySchema = z.object({
  status: z.enum(RECON_ITEM_STATUSES, {
    message: 'status must be matched, unmatched, missing_in_actual, missing_in_expected, or resolved.',
  }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const reconCloseSchema = z.object({
  notes: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'notes must be a string.' })
    .trim()
    .max(1000, 'notes must be no more than 1000 characters.')
    .optional(),
});

export const reconItemResolveSchema = z.object({
  notes: z
    .string({ error: (iss) => iss.input === undefined ? 'Enter a resolution note.' : undefined })
    .trim()
    .min(3, 'notes must be at least 3 characters.')
    .max(500, 'notes must be no more than 500 characters.'),
});

// ------------------------------------------------------------------ reports
// Shared query for the CSV report exports: each route picks the filters it
// needs (from/to for dated journals, driver_id/payment filters for ledgers).
// from/to are day-inclusive YYYY-MM-DD; routes turn them into UTC bounds.

export const reportQuerySchema = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    driver_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a UUID.').optional(),
    payment_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'payment_id must be a UUID.').optional(),
    payment_method: z.enum(['cash', 'online', 'upi'], {
      message: 'payment_method must be cash, online, or upi.',
    }).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.from && v.to && v.to < v.from) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'to must be on or after from.',
      });
    }
  });

// ------------------------------------------------------------------- RBAC

const permissionKey = z
  .string({ error: (iss) => iss.input === undefined ? undefined : 'permission keys must be strings.' })
  .min(2, 'permission keys must be at least 2 characters.')
  .max(80, 'permission keys must be no more than 80 characters.');

export const roleCreateSchema = z.object({
  name: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'name must be a string.' })
    .regex(/^[a-z][a-z0-9_]*$/, 'name must be snake_case (lowercase letters, digits, underscores).')
    .min(2, 'name must be at least 2 characters.')
    .max(40, 'name must be no more than 40 characters.'),
  description: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'description must be a string.' })
    .trim()
    .max(300, 'description must be no more than 300 characters.')
    .optional(),
  permissions: z
    .array(permissionKey)
    .max(50, 'a role can hold at most 50 permissions.')
    .default([]),
});

export const roleUpdateSchema = z
  .object({
    description: z
      .string({ error: (iss) => iss.input === undefined ? undefined : 'description must be a string.' })
      .trim()
      .max(300, 'description must be no more than 300 characters.')
      .optional(),
    permissions: z
      .array(permissionKey)
      .max(50, 'a role can hold at most 50 permissions.')
      .optional(),
  })
  .refine((v) => v.description !== undefined || v.permissions !== undefined, {
    message: 'provide a description or permissions to update.',
  });

export const memberGrantSchema = z.object({
  admin_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'admin_id must be a UUID.'),
});

// Settings center: the typed value itself is validated by encodeSetting
// (type/range/enum per SETTING_DEFS) — this schema only guarantees the key
// exists so a missing body yields encodeSetting's value_required 400.
export const settingsPutSchema = z.object({
  // optional: zod v4 requires unknown/any keys to be present; encodeSetting
  // owns the missing-value check (value_required).
  value: z.unknown().optional(),
});

// ----------------------------------------------------------------- Phase K
// Notification templates (editable copy for pushes/SMS/WhatsApp/email).
// Key format matches the seeded rows: lowercase dotted segments
// ('payout.completed', 'settlement.due').
export const TEMPLATE_CHANNELS = ['push', 'sms', 'whatsapp', 'email'];
export const TEMPLATE_LOCALES = ['en', 'hi'];
const TEMPLATE_KEY_RE = /^[a-z0-9][a-z0-9_.]{1,79}$/;

export const templateListQuerySchema = z.object({
  key: z.string().min(2).max(80).optional(),
  channel: z.enum(TEMPLATE_CHANNELS).optional(),
  locale: z.enum(TEMPLATE_LOCALES).optional(),
  // Query strings only — mapped to a boolean in the route (z.coerce.boolean
  // would turn the string 'false' into true).
  active: z.enum(['true', 'false']).optional(),
});

export const templatePutSchema = z.object({
  channel: z.enum(TEMPLATE_CHANNELS).default('push'),
  title: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'title must be a string.' })
    .trim()
    .min(1, 'title must not be empty when provided.')
    .max(200, 'title must be no more than 200 characters.')
    .nullable()
    .optional(),
  body: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'body must be a string.' })
    .min(2, 'body must be at least 2 characters.')
    .max(2000, 'body must be no more than 2000 characters.'),
  locale: z.enum(TEMPLATE_LOCALES).default('en'),
  is_active: z.boolean().default(true),
});

export const templatePreviewSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .optional(),
  body: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'body must be a string.' })
    .min(2, 'body must be at least 2 characters.')
    .max(2000, 'body must be no more than 2000 characters.'),
  vars: z
    .record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean()]),
    )
    .optional(),
});

// Path-key gate for PUT /notification-templates/:key (dotted lowercase,
// 2-80 chars) — same shape the migration seeds use.
export function isTemplateKeyValid(key) {
  return TEMPLATE_KEY_RE.test(key ?? '');
}

// POST /control-center/reminders/settlement/run (Phase L).
export const reminderRunSchema = z.object({
  dry_run: z.boolean().optional().default(false),
});

export { parseBody };
export { parseQuery };

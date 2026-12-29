// Zod schemas for the maker-checker approval workflow (Phase D). The
// envelope validates entity/action; the payload is parsed per entity_type
// IN THE ROUTE (switch, not zod unions — payloads differ completely per
// entity, the shared part is only the envelope). Settings payloads are
// additionally run through encodeSetting() at stage time so a bad value
// 400s BEFORE any checker sees the request.
import { z } from 'zod';
import { parseBody, parseQuery } from './payments.js';
import { SETTING_KEYS } from '../services/settings.js';

export const APPROVAL_ENTITY_TYPES = [
  'payout',
  'payment_adjustment',
  'commission_rule',
  'commission_profile',
  'admin_setting',
];

export const APPROVAL_ACTIONS = {
  payout: ['initiate'],
  payment_adjustment: ['create'],
  commission_rule: ['create'],
  commission_profile: ['set'],
  admin_setting: ['set'],
};

const uuidField = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'must be a valid UUID.');

export const approvalCreateSchema = z
  .object({
    entity_type: z.enum(APPROVAL_ENTITY_TYPES, {
      message: 'entity_type must be payout, payment_adjustment, commission_rule, commission_profile, or admin_setting.',
    }),
    action: z
      .string({ error: (iss) => iss.input === undefined ? 'Enter an action.' : undefined })
      .trim()
      .min(2, 'action must be at least 2 characters.')
      .max(40, 'action must be no more than 40 characters.'),
    driver_id: uuidField.optional(),
    payload: z.record(z.string(), z.any()),
  })
  .superRefine((v, ctx) => {
    const allowed = APPROVAL_ACTIONS[v.entity_type];
    if (!allowed.includes(v.action)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['action'],
        message: `action for ${v.entity_type} must be ${allowed.join(' or ')}.`,
      });
    }
    if (v.entity_type === 'commission_profile' && !v.driver_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['driver_id'],
        message: 'driver_id is required for commission_profile.',
      });
    }
  });

export const payoutPayloadSchema = z.object({
  driver_id: uuidField,
  amount_rs: z
    .number({ error: (iss) => iss.input === undefined ? undefined : 'amount_rs must be a number.' })
    .positive('amount_rs must be greater than 0.')
    .max(10000000, 'amount_rs must be no more than 10,000,000.'),
  method: z.enum(['upi', 'bank_transfer', 'cash'], {
    message: 'method must be upi, bank_transfer, or cash.',
  }),
  reference_no: z
    .string({ error: (iss) => iss.input === undefined ? undefined : 'reference_no must be a string.' })
    .trim()
    .min(2, 'reference_no must be at least 2 characters.')
    .max(100, 'reference_no must be no more than 100 characters.')
    .optional(),
});

// Mirrors payment_adjustments: INTEGER deltas, nonzero pair, reason 3-500.
export const adjustmentPayloadSchema = z
  .object({
    payment_id: uuidField,
    commission_delta_paise: z
      .number({ error: (iss) => iss.input === undefined ? undefined : 'commission_delta_paise must be a number.' })
      .int('commission_delta_paise must be an integer (paise).'),
    earning_delta_paise: z
      .number({ error: (iss) => iss.input === undefined ? undefined : 'earning_delta_paise must be a number.' })
      .int('earning_delta_paise must be an integer (paise).'),
    reason: z
      .string({ error: (iss) => iss.input === undefined ? 'Enter a reason.' : undefined })
      .trim()
      .min(3, 'reason must be at least 3 characters.')
      .max(500, 'reason must be no more than 500 characters.'),
  })
  .superRefine((v, ctx) => {
    if (v.commission_delta_paise === 0 && v.earning_delta_paise === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['earning_delta_paise'],
        message: 'at least one delta must be non-zero.',
      });
    }
  });

export const settingPayloadSchema = z.object({
  key: z.enum(SETTING_KEYS, {
    message: 'key must be a known admin setting.',
  }),
  // Native JSON type — encodeSetting() judges it (number/boolean/string).
  raw: z.union([z.string(), z.number(), z.boolean()], { error: (iss) => iss.input === undefined ? undefined : 'raw must be a string, number, or boolean.' }),
});

export const approvalReviewSchema = z
  .object({
    decision: z.enum(['approve', 'reject'], {
      message: 'decision must be approve or reject.',
    }),
    review_note: z
      .string({ error: (iss) => iss.input === undefined ? undefined : 'review_note must be a string.' })
      .trim()
      .max(500, 'review_note must be no more than 500 characters.')
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.decision === 'reject' && (!v.review_note || v.review_note.length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['review_note'],
        message: 'review_note of at least 3 characters is required to reject.',
      });
    }
  });

export const approvalListQuerySchema = z.object({
  status: z
    .enum(['pending', 'approved', 'rejected', 'cancelled', 'applied'], {
      message: 'status must be pending, approved, rejected, cancelled, or applied.',
    })
    .optional(),
  entity_type: z.enum(APPROVAL_ENTITY_TYPES, {
    message: 'entity_type must be payout, payment_adjustment, commission_rule, commission_profile, or admin_setting.',
  }).optional(),
  driver_id: uuidField.optional(),
  requested_by: uuidField.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// POST /control-center/payouts — amount is REQUIRED here (unlike the
// calculator, which suggests one).
export const payoutCreateSchema = payoutPayloadSchema;

export { parseBody, parseQuery };

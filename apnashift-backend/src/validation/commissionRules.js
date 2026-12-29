// Zod schemas for the commission rules engine (control-center endpoints).
// vehicle_type travels in API snake_case (pickup/mini_truck/mini_tractor);
// conversion to the DB display form happens in the route (VEHICLE_TO_DB).
// Cross-field scope rules mirror the commission_rules_scope_ck constraint:
// validated on CREATE, and on the MERGED state for PATCH (route re-parses
// the DB row + payload with ruleCreateSchema).
import { z } from 'zod';
import { parseBody, parseQuery } from './payments.js';

export const RULE_SCOPES = ['platform', 'vehicle_type', 'driver'];
export const API_VEHICLES = ['pickup', 'mini_truck', 'mini_tractor'];

const pctField = z
  .number({ error: (iss) => iss.input === undefined ? undefined : 'commission_pct must be a number (0-100).' })
  .min(0, 'commission_pct must be at least 0.')
  .max(100, 'commission_pct must be no more than 100.')
  .refine((v) => Math.round(v * 100) === v * 100, {
    message: 'commission_pct must have at most 2 decimal places.',
  });

const ruleShape = {
  name: z
    .string({ error: (iss) => iss.input === undefined ? 'Enter a rule name.' : undefined })
    .trim()
    .min(2, 'name must be at least 2 characters.')
    .max(120, 'name must be no more than 120 characters.'),
  scope: z.enum(RULE_SCOPES, {
    message: 'scope must be platform, vehicle_type, or driver.',
  }),
  vehicle_type: z
    .enum(API_VEHICLES, {
      message: 'vehicle_type must be pickup, mini_truck, or mini_tractor.',
    })
    .optional(),
  driver_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a UUID.').optional(),
  commission_pct: pctField,
  priority: z
    .number({ error: (iss) => iss.input === undefined ? undefined : 'priority must be an integer (0-1000).' })
    .int('priority must be an integer.')
    .min(0, 'priority must be at least 0.')
    .max(1000, 'priority must be no more than 1000.')
    .optional()
    .default(100),
  effective_from: z
    .string()
    .datetime({ message: 'effective_from must be an ISO date-time.' })
    .optional(),
  effective_to: z
    .string()
    .datetime({ message: 'effective_to must be an ISO date-time.' })
    .optional(),
  status: z
    .enum(['active', 'inactive'], {
      message: 'status must be active or inactive.',
    })
    .optional()
    .default('active'),
  notes: z.string().trim().max(500, 'notes must be no more than 500 characters.').optional(),
};

function scopeIssues(v, ctx) {
  const issue = (path, message) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (v.scope === 'platform') {
    if (v.vehicle_type) issue(['vehicle_type'], 'platform scope cannot set vehicle_type.');
    if (v.driver_id) issue(['driver_id'], 'platform scope cannot set driver_id.');
  } else if (v.scope === 'vehicle_type') {
    if (!v.vehicle_type) issue(['vehicle_type'], 'vehicle_type scope requires vehicle_type.');
    if (v.driver_id) issue(['driver_id'], 'vehicle_type scope cannot set driver_id.');
  } else if (v.scope === 'driver') {
    if (!v.driver_id) issue(['driver_id'], 'driver scope requires driver_id.');
    if (v.vehicle_type) issue(['vehicle_type'], 'driver scope cannot set vehicle_type.');
  }
}

function windowIssues(v, ctx) {
  if (v.effective_from && v.effective_to && new Date(v.effective_to) <= new Date(v.effective_from)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['effective_to'],
      message: 'effective_to must be after effective_from.',
    });
  }
}

export const ruleCreateSchema = z.object(ruleShape).superRefine((v, ctx) => {
  scopeIssues(v, ctx);
  windowIssues(v, ctx);
});

// PATCH: field-level only. The route merges the payload with the DB row and
// re-runs ruleCreateSchema so scope/window rules judge MERGED state (a scope
// flip must not demand fields the payload legitimately omits).
export const ruleUpdateSchema = z.object(ruleShape).partial().superRefine(windowIssues);

export const ruleListQuerySchema = z.object({
  status: z.enum(['active', 'inactive', 'expired'], {
    message: 'status must be active, inactive, or expired.',
  }).optional(),
  scope: z.enum(RULE_SCOPES, {
    message: 'scope must be platform, vehicle_type, or driver.',
  }).optional(),
  vehicle_type: z
    .enum(API_VEHICLES, {
      message: 'vehicle_type must be pickup, mini_truck, or mini_tractor.',
    })
    .optional(),
  driver_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a UUID.').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const resolveQuerySchema = z.object({
  driver_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a UUID.').optional(),
  vehicle_type: z
    .enum(API_VEHICLES, {
      message: 'vehicle_type must be pickup, mini_truck, or mini_tractor.',
    })
    .optional(),
});

export const previewSchema = z.object({
  rule: ruleCreateSchema,
  driver_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'driver_id must be a UUID.').optional(),
  vehicle_type: z
    .enum(API_VEHICLES, {
      message: 'vehicle_type must be pickup, mini_truck, or mini_tractor.',
    })
    .optional(),
});

export const profileListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// PUT override: pct NULL clears (fall through to rules) and needs no reason;
// a real pct REQUIRES a reason — it explains why this driver differs.
export const profileUpdateSchema = z
  .object({
    commission_pct: z.number({ error: (iss) => iss.input === undefined ? 'Enter commission_pct (0-100) or null to clear.' : 'commission_pct must be a number or null.' }).nullable(),
    reason: z
      .string()
      .trim()
      .min(3, 'reason must be at least 3 characters.')
      .max(500, 'reason must be no more than 500 characters.')
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.commission_pct === null || v.commission_pct === undefined) return;
    if (v.commission_pct < 0 || v.commission_pct > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['commission_pct'],
        message: 'commission_pct must be between 0 and 100.',
      });
    } else if (Math.round(v.commission_pct * 100) !== v.commission_pct * 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['commission_pct'],
        message: 'commission_pct must have at most 2 decimal places.',
      });
    }
    if (!v.reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'reason is required when setting a driver override.',
      });
    }
  });

export { parseBody, parseQuery };

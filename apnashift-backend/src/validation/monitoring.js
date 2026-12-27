// Zod schemas for the monitoring dashboard API (admin).
import { z } from 'zod';
import {
  ALERT_TYPES,
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  ERROR_SEVERITIES,
  ERROR_STATUSES,
  ERROR_CATEGORIES,
} from '../services/monitoring.js';

const page = z.coerce.number().int().min(1).max(10000).default(1);
const limit = z.coerce.number().int().min(1).max(200).default(25);
const search = z.string().trim().min(1).max(100).optional();
const isoDate = z.string().datetime({ message: 'must be an ISO date-time' }).optional();

export const errorListQuery = z.object({
  status: z.enum(ERROR_STATUSES).optional(),
  severity: z.enum(ERROR_SEVERITIES).optional(),
  category: z.enum(ERROR_CATEGORIES).optional(),
  q: search,
  page,
  limit,
});

export const errorStatusBody = z.object({
  status: z.enum(ERROR_STATUSES),
  notes: z.string().trim().max(500).optional(),
});

export const activityQuery = z.object({
  q: search, // matches action / entity / path / actor id / ip
  actor_type: z.enum(['user', 'driver', 'admin', 'system', 'anonymous']).optional(),
  actor_id: z.string().trim().max(100).optional(),
  entity: z.string().trim().max(60).optional(),
  method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  ip: z.string().trim().max(60).optional(),
  from: isoDate,
  to: isoDate,
  page,
  limit,
});

export const alertListQuery = z.object({
  type: z.enum(ALERT_TYPES).optional(),
  status: z.enum(ALERT_STATUSES).optional(),
  severity: z.enum(ALERT_SEVERITIES).optional(),
  page,
  limit,
});

export const alertStatusBody = z.object({
  status: z.enum(['acknowledged', 'resolved']),
});

export const alertCreateBody = z.object({
  type: z.enum(ALERT_TYPES),
  severity: z.enum(ALERT_SEVERITIES).default('warning'),
  title: z.string().trim().min(3).max(200),
  message: z.string().trim().max(1000).optional(),
});

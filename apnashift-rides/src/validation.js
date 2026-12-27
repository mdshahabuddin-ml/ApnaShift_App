// Zod schemas for ride APIs.
import { z } from 'zod';

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const address = z.string().trim().min(3).max(300);

export const createRideSchema = z.object({
  pickup_lat: lat,
  pickup_lng: lng,
  pickup_address: address,
  drop_lat: lat,
  drop_lng: lng,
  drop_address: address,
});

export const presenceSchema = z.object({
  online: z.boolean(),
  lat: lat.optional(),
  lng: lng.optional(),
});

export const rideStatusSchema = z.object({
  status: z.enum(['arrived', 'in_progress', 'completed']),
});

export const cancelRideSchema = z.object({
  reason: z.enum([
    'wrong_pickup',
    'wrong_drop',
    'changed_plan',
    'duplicate',
    'driver_issue',
    'no_driver',
    'other',
  ]),
});

export const listRidesSchema = z.object({
  status: z
    .enum(['searching', 'accepted', 'arrived', 'in_progress', 'completed', 'cancelled'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

function parseBody(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = new Error('validation_failed');
    err.status = 400;
    err.details = result.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));
    throw err;
  }
  return result.data;
}

export { parseBody };

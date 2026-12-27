// Zod response contract for the itemized quote (the Node equivalent of a
// Pydantic response model). Routes parse their output through this before
// sending, so a malformed or inconsistent quote is a server error, never a
// silently wrong price shown to a customer.
import { z } from 'zod';

const money = z.number().finite().min(0);
const signedMoney = z.number().finite(); // fare_adjustment may round down

const otherChargeSchema = z.object({
  code: z.enum(['toll', 'parking', 'stairs', 'waiting', 'special_handling']),
  label: z.string().min(1),
  quantity: z.number().min(0),
  rate: money,
  amount: money,
});

export const priceBreakdownSchema = z
  .object({
    currency: z.literal('INR'),
    distance_km: money,
    base_fare: money,
    distance_charge: z.object({ km: money, rate_per_km: money, amount: money }),
    vehicle_adjustment: z.object({ size_tier: z.enum(['chhota', 'bada']), amount: money }),
    load_adjustment: z.object({
      weight_kg: money,
      weight_charge: money,
      item_count: z.number().int().min(1),
      items_charge: money,
      bulky_charge: money,
      amount: money,
    }),
    helper_charge: z.object({ count: z.number().int().min(0), rate: money, amount: money }),
    fare_adjustment: z.object({ label: z.string(), minimum_fare: money, amount: signedMoney }),
    other_charges: z.array(otherChargeSchema).length(5),
    other_charges_total: money,
    subtotal: money,
    tax: z.object({ percent: z.number().min(0).max(100), amount: money }),
    total: money,
  })
  .superRefine((b, ctx) => {
    const lines =
      b.base_fare +
      b.distance_charge.amount +
      b.vehicle_adjustment.amount +
      b.load_adjustment.amount +
      b.helper_charge.amount +
      b.fare_adjustment.amount +
      b.other_charges_total;
    if (Math.abs(lines - b.subtotal) > 0.011) {
      ctx.addIssue({ code: 'custom', message: 'breakdown lines do not sum to subtotal' });
    }
    if (Math.abs(b.subtotal + b.tax.amount - b.total) > 0.011) {
      ctx.addIssue({ code: 'custom', message: 'subtotal + tax != total' });
    }
  });

export const quoteResponseSchema = z
  .object({
    ok: z.literal(true),
    vehicle_type: z.enum(['pickup', 'mini_truck', 'mini_tractor']),
    total: money,
    estimate_min: money,
    estimate_max: money,
    breakdown: priceBreakdownSchema,
  })
  .passthrough(); // legacy flat fields (base_fare, distance_fare, ...) pass through

// Throws a 500 (not a validation 400 — the client did nothing wrong).
export function assertQuoteResponse(body) {
  const r = quoteResponseSchema.safeParse(body);
  if (!r.success) {
    const err = new Error('quote_contract_violation');
    err.status = 500;
    err.code = 'PRICING_CONTRACT';
    throw err;
  }
  return r.data;
}

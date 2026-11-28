// One quote implementation for every endpoint that prices a trip:
// POST /api/bookings/estimate-price (existing clients) and
// POST /api/pricing/quote (itemized pricing API). Body must already be
// parsed by estimateSchema. Output is checked by the Zod response contract.
import { buildEstimate } from './pricing.js';
import { ratesFor } from './bookings.js';
import { loadPricingConfig } from './pricingConfig.js';
import { pricingArgsFromBody } from '../validation/booking.js';
import { assertQuoteResponse } from '../validation/pricing.js';

export async function quoteFromBody(body) {
  const { helperCount, extras } = pricingArgsFromBody(body);
  const estimate = await buildEstimate({
    pickup: body.pickup,
    drop: body.drop,
    vehicleType: body.vehicle_type,
    helperNeeded: body.helper_needed,
    vehicleSizeTier: body.vehicle_size_tier,
    goodsWeightKg: body.goods_weight_kg,
    itemCount: body.item_count,
    hasBulkyItem: body.has_bulky_item,
    helperCount,
    extras,
    pricingConfig: await loadPricingConfig(),
    rates: await ratesFor(body.vehicle_type),
  });
  return assertQuoteResponse({ ok: true, ...estimate });
}

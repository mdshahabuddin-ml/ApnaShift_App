// Price calculation. Pure functions — no DB/provider here.
// Rates always come from pricing_rules table (see route), never hardcoded.
// Formula (023):
//   raw = base + distance*rate + size_extra + weight_slab
//       + (bulky ? 100 : 0) + max(0, item_count-5)*20 + (helper ? helper_rs : 0)
//   total = round10(MAX(minimum_fare, raw))
// Weight slabs (kg): <=100 -> weight_0_100, <=300 -> weight_100_300,
// <=500 -> weight_300_500, >500 -> weight_500_plus.
// Size tiers: 'chhota' -> size_small_extra, 'bada' -> size_big_extra.
import { getDistanceKm } from './distance.js';

// Single-city MVP: no bookings over 500 km (DB CHECK is the backup,
// rejected here with 400 for a clean client error).
export const MAX_DISTANCE_KM = 500;

// Formula constants (spec-fixed, not admin-editable):
// bulky item surcharge + per-item charge beyond 5 items.
export const BULKY_CHARGE_RS = 100;
export const EXTRA_ITEM_CHARGE_RS = 20;
export const FREE_ITEM_COUNT = 5;

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function round10(n) {
  return Math.round(Number(n) / 10) * 10;
}

export function weightSlabCharge(weightKg, rule) {
  const w = Math.max(0, Number(weightKg) || 0);
  if (w <= 100) return round2(rule.weight0100 ?? rule.weight_0_100 ?? 0);
  if (w <= 300) return round2(rule.weight100300 ?? rule.weight_100_300 ?? 0);
  if (w <= 500) return round2(rule.weight300500 ?? rule.weight_300_500 ?? 0);
  return round2(rule.weight500plus ?? rule.weight_500_plus ?? 0);
}

export function sizeCharge(sizeTier, rule) {
  if (sizeTier === 'bada') return round2(rule.sizeBigExtra ?? rule.size_big_extra ?? 0);
  return round2(rule.sizeSmallExtra ?? rule.size_small_extra ?? 0);
}

// helper_count (0..n) wins when given; else legacy boolean (true -> 1).
// A client sending helper_needed=true with helper_count=0 still gets 1.
export function resolveHelperCount(helperCount, helperNeeded) {
  const n = helperCount === null || helperCount === undefined
    ? 0
    : Math.max(0, Math.trunc(Number(helperCount) || 0));
  return Math.max(n, helperNeeded ? 1 : 0);
}

// distanceKm >= 0. Total to nearest Rs 10, range is -10% / +10% of total.
export function computeQuote({
  distanceKm,
  baseRs,
  perKmRs,
  helperRs,
  helperNeeded,
  minimumFare = 0,
  sizeSmallExtra = 0,
  sizeBigExtra = 0,
  weight0100 = 0,
  weight100300 = 0,
  weight300500 = 0,
  weight500plus = 0,
  weight_0_100,
  weight_100_300,
  weight_300_500,
  weight_500_plus,
  size_small_extra,
  size_big_extra,
  vehicleSizeTier = 'chhota',
  goodsWeightKg = 0,
  itemCount = 1,
  hasBulkyItem = false,
  // Admin-configurable (settings registry 'pricing.*'); defaults = the
  // original spec constants so existing callers get identical totals.
  helperCount = null,
  bulkyChargeRs = BULKY_CHARGE_RS,
  extraItemChargeRs = EXTRA_ITEM_CHARGE_RS,
  freeItemCount = FREE_ITEM_COUNT,
}) {
  const km = Math.max(0, Number(distanceKm) || 0);
  const rule = {
    size_small_extra: size_small_extra ?? sizeSmallExtra ?? 0,
    size_big_extra: size_big_extra ?? sizeBigExtra ?? 0,
    weight_0_100: weight_0_100 ?? weight0100 ?? 0,
    weight_100_300: weight_100_300 ?? weight100300 ?? 0,
    weight_300_500: weight_300_500 ?? weight300500 ?? 0,
    weight_500_plus: weight_500_plus ?? weight500plus ?? 0,
  };
  const base_fare = round2(baseRs);
  const distance_fare = round2(Number(perKmRs) * km);
  const size_charge = sizeCharge(vehicleSizeTier, rule);
  const weight_charge = weightSlabCharge(goodsWeightKg, rule);
  const bulky_charge = hasBulkyItem ? round2(bulkyChargeRs) : 0;
  const count = Math.max(1, Math.min(100, Math.trunc(Number(itemCount) || 1)));
  const items_charge = round2(
    Math.max(0, count - Math.max(0, Math.trunc(Number(freeItemCount) || 0))) *
      Number(extraItemChargeRs),
  );
  // helperCount (new) wins; legacy boolean helperNeeded == 1 helper.
  const helpers = resolveHelperCount(helperCount, helperNeeded);
  const helper_charge = round2(helpers * Number(helperRs));
  const minimum_fare = round2(minimumFare);
  const raw = base_fare + distance_fare + size_charge + weight_charge + bulky_charge + items_charge + helper_charge;
  const total = round10(Math.max(minimum_fare, raw));
  return {
    distance_km: round2(km),
    base_fare,
    distance_fare,
    size_charge,
    weight_charge,
    bulky_charge,
    items_charge,
    helper_charge,
    minimum_fare,
    total,
    estimate_min: round10(total * 0.9),
    estimate_max: round10(total * 1.1),
  };
}

// ---------------------------------------------------------------------------
// Itemized customer quote (pricing engine v3).
//   Subtotal = Base Fare + Distance x Rate/km + Vehicle Adjustment
//            + Load Adjustment + Helper Charge + Other Approved Charges
//            (+ minimum-fare/rounding adjustment, disclosed as its own line)
//   Customer Total = Subtotal + Tax
// All rates arrive as arguments (pricing_rules row + admin settings) — this
// function is pure. Every charge is a separate disclosed line, and the lines
// always sum exactly to subtotal (tests assert it).
// ---------------------------------------------------------------------------

// Default config (Rs / counts / percent). Zero-rate extras + 0% tax mean an
// unconfigured install quotes exactly what the legacy engine quoted.
export const DEFAULT_PRICING_CONFIG = Object.freeze({
  bulkyChargeRs: BULKY_CHARGE_RS,
  extraItemChargeRs: EXTRA_ITEM_CHARGE_RS,
  freeItemCount: FREE_ITEM_COUNT,
  maxHelpers: 4,
  tollFlatRs: 0,
  parkingChargeRs: 0,
  stairsPerFloorRs: 0,
  freeWaitingMinutes: 15,
  waitingPerMinuteRs: 0,
  specialHandlingRs: 0,
  taxPercent: 0,
});

export const OTHER_CHARGE_CODES = ['toll', 'parking', 'stairs', 'waiting', 'special_handling'];

function floorsCharged(floor, hasLift) {
  const f = Math.max(0, Math.trunc(Number(floor) || 0));
  return hasLift ? 0 : f;
}

// Other disclosed charges — always all five lines (amount 0 when n/a), so
// the customer sees exactly what can be charged and why.
export function computeOtherCharges(extras = {}, cfg = DEFAULT_PRICING_CONFIG) {
  const floors =
    floorsCharged(extras.pickupFloor, extras.pickupHasLift) +
    floorsCharged(extras.dropFloor, extras.dropHasLift);
  const waitMin = Math.max(0, Math.trunc(Number(extras.waitingMinutes) || 0));
  const billableWait = Math.max(0, waitMin - Math.max(0, Number(cfg.freeWaitingMinutes) || 0));
  return [
    {
      code: 'toll',
      label: 'Toll charges',
      quantity: extras.tollRoute ? 1 : 0,
      rate: round2(cfg.tollFlatRs),
      amount: extras.tollRoute ? round2(cfg.tollFlatRs) : 0,
    },
    {
      code: 'parking',
      label: 'Parking charges',
      quantity: extras.needsParking ? 1 : 0,
      rate: round2(cfg.parkingChargeRs),
      amount: extras.needsParking ? round2(cfg.parkingChargeRs) : 0,
    },
    {
      code: 'stairs',
      label: 'Stairs / floor charges (no lift)',
      quantity: floors,
      rate: round2(cfg.stairsPerFloorRs),
      amount: round2(floors * Number(cfg.stairsPerFloorRs)),
    },
    {
      code: 'waiting',
      label: 'Extra waiting time (per minute)',
      quantity: billableWait,
      rate: round2(cfg.waitingPerMinuteRs),
      amount: round2(billableWait * Number(cfg.waitingPerMinuteRs)),
    },
    {
      code: 'special_handling',
      label: 'Special handling (fragile / valuable)',
      quantity: extras.specialHandling ? 1 : 0,
      rate: round2(cfg.specialHandlingRs),
      amount: extras.specialHandling ? round2(cfg.specialHandlingRs) : 0,
    },
  ];
}

export function computeTax(subtotal, taxPercent) {
  const pct = Math.max(0, Number(taxPercent) || 0);
  return round2((Number(subtotal) * pct) / 100);
}

// rule: pricing_rules shape (camel or snake). cfg: DEFAULT_PRICING_CONFIG shape.
// input: { distanceKm, helperNeeded, helperCount, vehicleSizeTier,
//          goodsWeightKg, itemCount, hasBulkyItem, extras{...} }
export function computePriceBreakdown({ rule, cfg = DEFAULT_PRICING_CONFIG, input }) {
  const c = { ...DEFAULT_PRICING_CONFIG, ...cfg };
  const helpers = resolveHelperCount(input.helperCount, input.helperNeeded);
  if (helpers > c.maxHelpers) {
    const err = new Error('too_many_helpers');
    err.status = 400;
    throw err;
  }
  const q = computeQuote({
    distanceKm: input.distanceKm,
    baseRs: rule.baseRs ?? rule.base_rs,
    perKmRs: rule.perKmRs ?? rule.per_km_rs,
    helperRs: rule.helperRs ?? rule.helper_rs,
    helperNeeded: false,
    helperCount: helpers,
    minimumFare: rule.minimumFare ?? rule.minimum_fare ?? 0,
    size_small_extra: rule.sizeSmallExtra ?? rule.size_small_extra ?? 0,
    size_big_extra: rule.sizeBigExtra ?? rule.size_big_extra ?? 0,
    weight_0_100: rule.weight0100 ?? rule.weight_0_100 ?? 0,
    weight_100_300: rule.weight100300 ?? rule.weight_100_300 ?? 0,
    weight_300_500: rule.weight300500 ?? rule.weight_300_500 ?? 0,
    weight_500_plus: rule.weight500plus ?? rule.weight_500_plus ?? 0,
    vehicleSizeTier: input.vehicleSizeTier,
    goodsWeightKg: input.goodsWeightKg,
    itemCount: input.itemCount,
    hasBulkyItem: input.hasBulkyItem,
    bulkyChargeRs: c.bulkyChargeRs,
    extraItemChargeRs: c.extraItemChargeRs,
    freeItemCount: c.freeItemCount,
  });
  const vehicle_adjustment = q.size_charge;
  const load_adjustment = round2(q.weight_charge + q.bulky_charge + q.items_charge);
  const rawCore = round2(
    q.base_fare + q.distance_fare + vehicle_adjustment + load_adjustment + q.helper_charge,
  );
  // Legacy core fare = round10(max(minimum, raw)); the difference is
  // disclosed (never hidden inside another line).
  const fare_adjustment = round2(q.total - rawCore);
  const other_charges = computeOtherCharges(input.extras ?? {}, c);
  const other_total = round2(other_charges.reduce((s, x) => s + x.amount, 0));
  const subtotal = round2(q.total + other_total);
  const tax_amount = computeTax(subtotal, c.taxPercent);
  const total = round2(subtotal + tax_amount);
  return {
    legacy: q,
    breakdown: {
      currency: 'INR',
      distance_km: q.distance_km,
      base_fare: q.base_fare,
      distance_charge: {
        km: q.distance_km,
        rate_per_km: round2(rule.perKmRs ?? rule.per_km_rs),
        amount: q.distance_fare,
      },
      vehicle_adjustment: {
        size_tier: input.vehicleSizeTier ?? 'chhota',
        amount: vehicle_adjustment,
      },
      load_adjustment: {
        weight_kg: Math.max(0, Number(input.goodsWeightKg) || 0),
        weight_charge: q.weight_charge,
        item_count: Math.max(1, Math.trunc(Number(input.itemCount) || 1)),
        items_charge: q.items_charge,
        bulky_charge: q.bulky_charge,
        amount: load_adjustment,
      },
      helper_charge: {
        count: helpers,
        rate: round2(rule.helperRs ?? rule.helper_rs),
        amount: q.helper_charge,
      },
      fare_adjustment: {
        label: 'Minimum fare / rounding',
        minimum_fare: q.minimum_fare,
        amount: fare_adjustment,
      },
      other_charges,
      other_charges_total: other_total,
      subtotal,
      tax: { percent: Math.max(0, Number(c.taxPercent) || 0), amount: tax_amount },
      total,
    },
    total,
  };
}

// Full estimate: pass a real provider via measure, or a mock fn in tests.
export async function buildEstimate({
  pickup,
  drop,
  vehicleType,
  helperNeeded,
  rates,
  vehicleSizeTier = 'chhota',
  goodsWeightKg = 0,
  itemCount = 1,
  hasBulkyItem = false,
  helperCount = null,
  extras = {},
  pricingConfig = DEFAULT_PRICING_CONFIG,
  measure = getDistanceKm,
}) {
  const rule = rates[vehicleType];
  if (!rule) {
    const err = new Error('unknown_vehicle');
    err.status = 400;
    throw err;
  }
  const km = await measure(pickup, drop);
  // DB CHECK is distance_km > 0 — reject identical/too-close pins here with
  // a clean 400 instead of letting the INSERT blow up as a 500.
  if (!(km > 0)) {
    const err = new Error('invalid_route');
    err.status = 400;
    throw err;
  }
  if (round2(km) > MAX_DISTANCE_KM) {
    const err = new Error('distance_too_far');
    err.status = 400;
    throw err;
  }
  const { legacy, breakdown, total } = computePriceBreakdown({
    rule,
    cfg: pricingConfig,
    input: {
      distanceKm: km,
      helperNeeded,
      helperCount,
      vehicleSizeTier,
      goodsWeightKg,
      itemCount,
      hasBulkyItem,
      extras,
    },
  });
  // Legacy flat fields kept for existing web/Flutter clients; `total` is
  // the customer total (= legacy total when extras/tax are unconfigured).
  return {
    vehicle_type: vehicleType,
    ...legacy,
    total,
    estimate_min: round10(total * 0.9),
    estimate_max: round10(total * 1.1),
    breakdown,
  };
}

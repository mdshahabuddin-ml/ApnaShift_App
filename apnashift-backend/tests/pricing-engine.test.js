// Pricing engine v3 — pure unit tests (no DB, no maps provider).
// One block per component + the final total, plus legacy parity.
import { describe, it, expect } from 'vitest';
import {
  computeQuote,
  computePriceBreakdown,
  computeOtherCharges,
  computeTax,
  resolveHelperCount,
  buildEstimate,
  DEFAULT_PRICING_CONFIG,
} from '../src/services/pricing.js';
import { toPricingConfig } from '../src/services/pricingConfig.js';

// Rates as they come from a pricing_rules row (admin-configured).
const RULE = {
  baseRs: 450,
  perKmRs: 22.5,
  helperRs: 200,
  minimumFare: 0,
  sizeSmallExtra: 0,
  sizeBigExtra: 150,
  weight0100: 0,
  weight100300: 100,
  weight300500: 200,
  weight500plus: 400,
};

function quote(input, cfg = DEFAULT_PRICING_CONFIG, rule = RULE) {
  return computePriceBreakdown({
    rule,
    cfg,
    input: { distanceKm: 10, vehicleSizeTier: 'chhota', goodsWeightKg: 0, itemCount: 1, ...input },
  }).breakdown;
}

function lineSum(b) {
  return (
    b.base_fare +
    b.distance_charge.amount +
    b.vehicle_adjustment.amount +
    b.load_adjustment.amount +
    b.helper_charge.amount +
    b.fare_adjustment.amount +
    b.other_charges_total
  );
}

describe('base fare + distance charge', () => {
  it('distance = km x rate/km, base from the rule', () => {
    const b = quote({ distanceKm: 12 });
    expect(b.base_fare).toBe(450);
    expect(b.distance_charge).toEqual({ km: 12, rate_per_km: 22.5, amount: 270 });
  });
});

describe('vehicle adjustment (vehicle type + capacity tier)', () => {
  it('chhota uses size_small_extra, bada uses size_big_extra', () => {
    expect(quote({ vehicleSizeTier: 'chhota' }).vehicle_adjustment.amount).toBe(0);
    expect(quote({ vehicleSizeTier: 'bada' }).vehicle_adjustment.amount).toBe(150);
  });
});

describe('load adjustment (weight + quantity)', () => {
  it('weight slabs', () => {
    expect(quote({ goodsWeightKg: 50 }).load_adjustment.weight_charge).toBe(0);
    expect(quote({ goodsWeightKg: 250 }).load_adjustment.weight_charge).toBe(100);
    expect(quote({ goodsWeightKg: 450 }).load_adjustment.weight_charge).toBe(200);
    expect(quote({ goodsWeightKg: 900 }).load_adjustment.weight_charge).toBe(400);
  });
  it('items beyond the free count + bulky surcharge use admin config', () => {
    const cfg = { ...DEFAULT_PRICING_CONFIG, freeItemCount: 3, extraItemChargeRs: 25, bulkyChargeRs: 150 };
    const b = quote({ itemCount: 7, hasBulkyItem: true, goodsWeightKg: 250 }, cfg);
    expect(b.load_adjustment.items_charge).toBe(100); // (7-3) x 25
    expect(b.load_adjustment.bulky_charge).toBe(150);
    expect(b.load_adjustment.amount).toBe(350); // 100 weight + 100 items + 150 bulky
  });
});

describe('helper charge', () => {
  it('count x rate', () => {
    expect(quote({ helperCount: 3 }).helper_charge).toEqual({ count: 3, rate: 200, amount: 600 });
  });
  it('legacy boolean helper_needed = 1 helper; count wins when larger', () => {
    expect(resolveHelperCount(null, true)).toBe(1);
    expect(resolveHelperCount(0, true)).toBe(1);
    expect(resolveHelperCount(2, true)).toBe(2);
    expect(resolveHelperCount(undefined, false)).toBe(0);
  });
  it('more helpers than admin max -> 400 too_many_helpers', () => {
    expect(() => quote({ helperCount: 5 }, { ...DEFAULT_PRICING_CONFIG, maxHelpers: 4 })).toThrow(
      'too_many_helpers',
    );
  });
});

describe('other disclosed charges', () => {
  const cfg = {
    ...DEFAULT_PRICING_CONFIG,
    tollFlatRs: 80,
    parkingChargeRs: 50,
    stairsPerFloorRs: 30,
    freeWaitingMinutes: 15,
    waitingPerMinuteRs: 2,
    specialHandlingRs: 120,
  };
  it('always returns all five lines, each separately', () => {
    const lines = computeOtherCharges({}, cfg);
    expect(lines.map((l) => l.code)).toEqual(['toll', 'parking', 'stairs', 'waiting', 'special_handling']);
    expect(lines.every((l) => l.amount === 0)).toBe(true);
  });
  it('each charge computed from its own rate', () => {
    const lines = computeOtherCharges(
      {
        tollRoute: true,
        needsParking: true,
        pickupFloor: 3,
        pickupHasLift: false,
        dropFloor: 5,
        dropHasLift: true, // lift -> no stairs charge for drop
        waitingMinutes: 40,
        specialHandling: true,
      },
      cfg,
    );
    const by = Object.fromEntries(lines.map((l) => [l.code, l]));
    expect(by.toll.amount).toBe(80);
    expect(by.parking.amount).toBe(50);
    expect(by.stairs).toMatchObject({ quantity: 3, amount: 90 });
    expect(by.waiting).toMatchObject({ quantity: 25, amount: 50 }); // 40 - 15 free
    expect(by.special_handling.amount).toBe(120);
  });
});

describe('tax', () => {
  it('percent of subtotal, rounded to paise', () => {
    expect(computeTax(1000, 18)).toBe(180);
    expect(computeTax(999.99, 5)).toBe(50);
    expect(computeTax(1000, 0)).toBe(0);
  });
});

describe('final total', () => {
  it('Subtotal = sum of every disclosed line; Total = Subtotal + Tax', () => {
    const cfg = {
      ...DEFAULT_PRICING_CONFIG,
      tollFlatRs: 80,
      stairsPerFloorRs: 30,
      taxPercent: 18,
    };
    const b = quote(
      {
        distanceKm: 10,
        vehicleSizeTier: 'bada',
        goodsWeightKg: 250,
        itemCount: 8,
        hasBulkyItem: true,
        helperCount: 2,
        extras: { tollRoute: true, pickupFloor: 2 },
      },
      cfg,
    );
    // 450 + 225 + 150 + (100 + 60 + 100) + 400 = 1485 -> round10 = 1490 (+5 adj)
    expect(b.fare_adjustment.amount).toBe(5);
    expect(b.other_charges_total).toBe(140); // toll 80 + stairs 2 x 30
    expect(b.subtotal).toBe(1630);
    expect(lineSum(b)).toBeCloseTo(b.subtotal, 2);
    expect(b.tax).toEqual({ percent: 18, amount: 293.4 });
    expect(b.total).toBe(1923.4);
  });
  it('minimum fare is applied to the core fare and disclosed', () => {
    const b = quote({ distanceKm: 1 }, DEFAULT_PRICING_CONFIG, { ...RULE, minimumFare: 900 });
    expect(b.fare_adjustment.amount).toBe(900 - 472.5);
    expect(b.subtotal).toBe(900);
  });
});

describe('legacy parity (unconfigured extras + 0% tax)', () => {
  it('total equals the old computeQuote total for the same inputs', () => {
    const inputs = [
      { distanceKm: 7.3, itemCount: 9, hasBulkyItem: true, goodsWeightKg: 320, vehicleSizeTier: 'bada', helperNeeded: true },
      { distanceKm: 0.8, itemCount: 1, goodsWeightKg: 0, vehicleSizeTier: 'chhota', helperNeeded: false },
    ];
    for (const i of inputs) {
      const old = computeQuote({ ...RULE, ...i, helperRs: RULE.helperRs, baseRs: RULE.baseRs, perKmRs: RULE.perKmRs });
      expect(quote(i).total).toBe(old.total);
    }
  });
  it('buildEstimate keeps every legacy field and adds breakdown', async () => {
    const est = await buildEstimate({
      pickup: { lat: 22.7, lng: 75.8 },
      drop: { lat: 22.8, lng: 75.9 },
      vehicleType: 'mini_truck',
      helperNeeded: true,
      rates: { mini_truck: RULE },
      measure: async () => 10,
    });
    for (const k of ['base_fare', 'distance_fare', 'size_charge', 'weight_charge', 'bulky_charge',
      'items_charge', 'helper_charge', 'minimum_fare', 'total', 'estimate_min', 'estimate_max']) {
      expect(est).toHaveProperty(k);
    }
    expect(est.total).toBe(est.breakdown.total);
    expect(est.helper_charge).toBe(200);
  });
});

describe('admin settings -> engine config', () => {
  it('paise settings become Rs; counts/percent pass through; unknown ignored', () => {
    const cfg = toPricingConfig([
      { key: 'pricing.toll_flat_paise', value: 8050 },
      { key: 'pricing.tax_percent', value: 18 },
      { key: 'pricing.free_item_count', value: 3 },
      { key: 'other.key', value: 5 },
    ]);
    expect(cfg.tollFlatRs).toBe(80.5);
    expect(cfg.taxPercent).toBe(18);
    expect(cfg.freeItemCount).toBe(3);
    expect(cfg.bulkyChargeRs).toBe(DEFAULT_PRICING_CONFIG.bulkyChargeRs);
  });
});

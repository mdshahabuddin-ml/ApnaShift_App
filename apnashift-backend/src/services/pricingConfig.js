// Admin-configured pricing engine rates (settings registry 'pricing.*').
// Reads via listSettings — registry defaults when a key was never set, and
// defaults (never a 500) on engines without admin_settings (CI's PG).
// Money settings are paise in the DB; the pure engine works in Rs.
import { listSettings } from './settings.js';
import { DEFAULT_PRICING_CONFIG } from './pricing.js';

const MAP = {
  'pricing.bulky_charge_paise': ['bulkyChargeRs', true],
  'pricing.extra_item_charge_paise': ['extraItemChargeRs', true],
  'pricing.free_item_count': ['freeItemCount', false],
  'pricing.max_helpers': ['maxHelpers', false],
  'pricing.toll_flat_paise': ['tollFlatRs', true],
  'pricing.parking_charge_paise': ['parkingChargeRs', true],
  'pricing.stairs_per_floor_paise': ['stairsPerFloorRs', true],
  'pricing.free_waiting_minutes': ['freeWaitingMinutes', false],
  'pricing.waiting_per_minute_paise': ['waitingPerMinuteRs', true],
  'pricing.special_handling_paise': ['specialHandlingRs', true],
  'pricing.tax_percent': ['taxPercent', false],
};

// Pure: settings rows -> engine config (exported for unit tests).
export function toPricingConfig(settings) {
  const cfg = { ...DEFAULT_PRICING_CONFIG };
  for (const s of settings) {
    const m = MAP[s.key];
    if (!m) continue;
    const n = Number(s.value);
    if (!Number.isFinite(n)) continue;
    cfg[m[0]] = m[1] ? n / 100 : n;
  }
  return cfg;
}

export async function loadPricingConfig() {
  return toPricingConfig(await listSettings('pricing'));
}

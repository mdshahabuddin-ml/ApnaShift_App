// Pricing API (engine v3).
//   POST /api/pricing/quote  — itemized quote (same engine as estimate-price)
//   GET  /api/pricing/rates  — disclosed, admin-configured rates (public)
// Rates are edited by admins via the existing endpoints:
//   per-vehicle rules : PUT /api/admin/pricing-rules                 (pricing_rules)
//   extras + tax      : PUT /api/admin/control-center/settings/:key (category 'pricing')
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { query } from '../db.js';
import { estimateSchema, parseBody } from '../validation/booking.js';
import { VEHICLE_TO_API } from '../validation/auth.js';
import { quoteFromBody } from '../services/quote.js';
import { loadPricingConfig } from '../services/pricingConfig.js';
import { maintenanceGate } from '../services/announcements.js';
import { appUpdateGate } from '../middleware/appUpdateGate.js';

export const pricingRoutes = Router();

const quoteLimiter = rateLimit({
  windowMs: config.estimateRateLimitWindowMs,
  limit: config.estimateRateLimitMax,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { ok: false, error: 'too_many_requests' },
});

// Validate BEFORE the DB-backed gates (bad body -> 400 even if DB is down).
function validateQuoteBody(req, res, next) {
  try {
    req.body = parseBody(estimateSchema, req.body);
    next();
  } catch (err) {
    next(err);
  }
}

pricingRoutes.post(
  '/quote',
  quoteLimiter,
  validateQuoteBody,
  maintenanceGate,
  appUpdateGate,
  async (req, res, next) => {
    try {
      res.json(await quoteFromBody(req.body));
    } catch (err) {
      next(err);
    }
  },
);

pricingRoutes.get('/rates', quoteLimiter, async (req, res, next) => {
  try {
    const rules = await query(
      `SELECT vehicle_type, base_rs, per_km_rs, helper_rs, minimum_fare,
              size_small_extra, size_big_extra,
              weight_0_100, weight_100_300, weight_300_500, weight_500_plus
         FROM pricing_rules ORDER BY base_rs`,
      [],
    );
    const cfg = await loadPricingConfig();
    res.json({
      ok: true,
      currency: 'INR',
      vehicles: rules.rows.map((r) => ({
        vehicle_type: VEHICLE_TO_API[r.vehicle_type] ?? r.vehicle_type,
        base_fare: Number(r.base_rs),
        rate_per_km: Number(r.per_km_rs),
        helper_rate: Number(r.helper_rs),
        minimum_fare: Number(r.minimum_fare ?? 0),
        vehicle_adjustment: { chhota: Number(r.size_small_extra ?? 0), bada: Number(r.size_big_extra ?? 0) },
        weight_slabs: {
          '0-100kg': Number(r.weight_0_100 ?? 0),
          '100-300kg': Number(r.weight_100_300 ?? 0),
          '300-500kg': Number(r.weight_300_500 ?? 0),
          '500kg+': Number(r.weight_500_plus ?? 0),
        },
      })),
      load: {
        bulky_item_charge: cfg.bulkyChargeRs,
        extra_item_charge: cfg.extraItemChargeRs,
        free_item_count: cfg.freeItemCount,
      },
      max_helpers: cfg.maxHelpers,
      other_charges: {
        toll_flat: cfg.tollFlatRs,
        parking: cfg.parkingChargeRs,
        stairs_per_floor: cfg.stairsPerFloorRs,
        free_waiting_minutes: cfg.freeWaitingMinutes,
        waiting_per_minute: cfg.waitingPerMinuteRs,
        special_handling: cfg.specialHandlingRs,
      },
      tax_percent: cfg.taxPercent,
    });
  } catch (err) {
    next(err);
  }
});

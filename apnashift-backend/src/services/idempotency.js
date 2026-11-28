// Idempotency-Key support (POST /api/bookings, Option A: separate DB-backed table).
// Header is optional. When sent, first success replays within (user_id, key) scope.
// Same key + different payload returns 422 idempotency_conflict. Bad format is 400.
import crypto from 'node:crypto';

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Extract key from header: absent/blank -> null (normal flow).
// Invalid format -> 400 invalid_idempotency_key.
export function parseIdempotencyKey(req) {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined || raw === null) return null;
  const key = String(raw).trim();
  if (key === '') return null;
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    const err = new Error('invalid_idempotency_key');
    err.status = 400;
    throw err;
  }
  return key;
}

// Stable hash to detect payload changes on replay.
// Only booking-intent fields (not price/distance — server computes those).
export function hashBookingRequest({
  pickup,
  drop,
  vehicle_type,
  helper_needed,
  item_description,
  scheduled_time,
  vehicle_size_tier,
  goods_weight_kg,
  item_count,
  has_bulky_item,
  pricing_extras = null,
}) {
  const base = {
    pickup,
    drop,
    vehicle_type,
    helper_needed,
    item_description: item_description ?? '',
    scheduled_time: scheduled_time ?? null,
    vehicle_size_tier: vehicle_size_tier ?? 'chhota',
    goods_weight_kg: goods_weight_kg ?? 0,
    item_count: item_count ?? 1,
    has_bulky_item: has_bulky_item ?? false,
  };
  // Pricing v3 extras join the hash ONLY when any is non-default, so keys
  // stored before v3 still match their (extras-free) payloads on replay.
  const extrasUsed =
    pricing_extras && Object.values(pricing_extras).some((v) => v !== 0 && v !== false && v != null);
  const canonical = JSON.stringify(extrasUsed ? { ...base, pricing_extras } : base);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

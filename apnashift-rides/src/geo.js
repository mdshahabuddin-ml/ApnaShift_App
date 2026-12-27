// Distance + simple fare estimate (no external provider — haversine only).
export const ROAD_FACTOR = 1.3;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * Math.asin(Math.sqrt(s)) * R * ROAD_FACTOR;
}

// Simple transparent estimate: base + per-km, floored at min. Rounded to ₹5.
export function estimateFare(distanceKm, { base, perKm, min }) {
  const raw = base + perKm * distanceKm;
  const floored = Math.max(raw, min);
  return Math.round(floored / 5) * 5;
}

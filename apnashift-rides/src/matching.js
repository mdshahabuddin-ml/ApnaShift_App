// Nearest-driver matching MVP:
//   online + verified + active drivers with recent GPS within radius
//   -> create pending ride_offers (first MAX), expire stale pending offers.
// Accept/decline is handled in routes (first accept wins via transaction).
import { query } from './db.js';
import { config } from './config.js';
import { haversineKm } from './geo.js';

// Presence considered fresh if last heartbeat within 3 minutes.
const PRESENT_FRESH_MS = 3 * 60 * 1000;

/**
 * Offer a searching ride to the nearest online drivers.
 * Returns { offered: number, drivers: string[] }.
 */
export async function dispatchRideOffers(ride) {
  const now = Date.now();
  const freshCutoff = new Date(now - PRESENT_FRESH_MS).toISOString();
  const ttlCutoff = new Date(now - config.matchOfferTtlMs).toISOString();

  // Expire stale pending offers for this ride (and any other open rides).
  await query(
    `UPDATE ride_offers SET status = 'expired', responded_at = SYSUTCDATETIME()
     WHERE status = 'pending' AND offered_at < @p1`,
    [ttlCutoff],
  );

  const candidates = await query(
    `SELECT dp.driver_id, dp.lat, dp.lng
     FROM driver_presence dp
     INNER JOIN drivers d ON d.id = dp.driver_id
     WHERE dp.is_online = 1
       AND dp.lat IS NOT NULL AND dp.lng IS NOT NULL
       AND dp.last_seen_at >= @p1
       AND d.is_verified = 1
       AND d.is_active = 1
       AND NOT EXISTS (
         SELECT 1 FROM ride_offers ro
         WHERE ro.ride_id = @p2 AND ro.driver_id = dp.driver_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM rides r
         WHERE r.driver_id = dp.driver_id
           AND r.status IN ('accepted', 'arrived', 'in_progress')
       )`,
    [freshCutoff, ride.id],
  );

  const withDist = candidates.rows
    .map((row) => ({
      driver_id: row.driver_id,
      lat: Number(row.lat),
      lng: Number(row.lng),
      dist: haversineKm(
        { lat: Number(ride.pickup_lat), lng: Number(ride.pickup_lng) },
        { lat: Number(row.lat), lng: Number(row.lng) },
      ),
    }))
    .filter((row) => row.dist <= config.matchRadiusKm)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, config.matchMaxOffers);

  const drivers = [];
  for (const c of withDist) {
    await query(
      `INSERT INTO ride_offers (ride_id, driver_id, status) VALUES (@p1, @p2, 'pending')`,
      [ride.id, c.driver_id],
    );
    drivers.push(c.driver_id);
  }

  return { offered: drivers.length, drivers };
}

/** Pending offers for a driver (driver-facing inbox). */
export async function pendingOffersForDriver(driverId) {
  return query(
    `SELECT ro.id AS offer_id, ro.offered_at,
            r.id AS ride_id, r.status, r.pickup_lat, r.pickup_lng, r.pickup_address,
            r.drop_lat, r.drop_lng, r.drop_address, r.distance_km, r.fare_estimate,
            r.created_at
     FROM ride_offers ro
     INNER JOIN rides r ON r.id = ro.ride_id
     WHERE ro.driver_id = @p1 AND ro.status = 'pending' AND r.status = 'searching'
     ORDER BY ro.offered_at DESC`,
    [driverId],
  );
}

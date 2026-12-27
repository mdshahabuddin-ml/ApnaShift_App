// Driver APIs: presence (online/GPS), offer inbox, accept/decline, ride status.
import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, requireRole } from '../auth.js';
import { presenceSchema, rideStatusSchema, parseBody } from '../validation.js';
import { pendingOffersForDriver, dispatchRideOffers } from '../matching.js';

export const driverRideRoutes = Router();

driverRideRoutes.use(requireAuth, requireRole('driver'));

async function loadDriver(driverId) {
  const result = await query(
    `SELECT id, is_verified, is_active FROM drivers WHERE id = @p1`,
    [driverId],
  );
  return result.rows[0] ?? null;
}

function publicOffer(row) {
  return {
    offer_id: row.offer_id,
    offered_at: row.offered_at,
    ride: {
      id: row.ride_id,
      status: row.status,
      pickup: {
        lat: Number(row.pickup_lat),
        lng: Number(row.pickup_lng),
        address: row.pickup_address,
      },
      drop: {
        lat: Number(row.drop_lat),
        lng: Number(row.drop_lng),
        address: row.drop_address,
      },
      distance_km: row.distance_km != null ? Number(row.distance_km) : null,
      fare_estimate: row.fare_estimate != null ? Number(row.fare_estimate) : null,
      created_at: row.created_at,
    },
  };
}

// POST /api/driver/rides/presence — online toggle + GPS heartbeat.
driverRideRoutes.post('/presence', async (req, res, next) => {
  try {
    const body = parseBody(presenceSchema, req.body);
    const driver = await loadDriver(req.user.id);
    if (!driver) return res.status(404).json({ ok: false, error: 'not_found' });
    if (!driver.is_verified || !driver.is_active) {
      return res.status(403).json({ ok: false, error: 'driver_unavailable' });
    }

    // Turning off: force online=0 and clear GPS so matching never picks them.
    const online = body.online;
    const lat = online ? (body.lat ?? null) : null;
    const lng = online ? (body.lng ?? null) : null;

    await query(
      `MERGE driver_presence AS t
       USING (SELECT @p1 AS driver_id) AS s ON t.driver_id = s.driver_id
       WHEN MATCHED THEN
         UPDATE SET is_online = @p2, lat = @p3, lng = @p4,
                    last_seen_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
       WHEN NOT MATCHED THEN
         INSERT (driver_id, is_online, lat, lng) VALUES (@p1, @p2, @p3, @p4);`,
      [req.user.id, online ? 1 : 0, lat, lng],
    );

    res.json({ ok: true, online, lat, lng });
  } catch (err) {
    next(err);
  }
});

// GET /api/driver/rides/offers — pending offers (accept/decline inbox).
driverRideRoutes.get('/offers', async (req, res, next) => {
  try {
    const result = await pendingOffersForDriver(req.user.id);
    res.json({ ok: true, offers: result.rows.map(publicOffer) });
  } catch (err) {
    next(err);
  }
});

// POST /api/driver/rides/offers/:offerId/accept — first accept wins.
driverRideRoutes.post('/offers/:offerId/accept', async (req, res, next) => {
  try {
    const driver = await loadDriver(req.user.id);
    if (!driver || !driver.is_verified || !driver.is_active) {
      return res.status(403).json({ ok: false, error: 'driver_unavailable' });
    }

    // Atomic: claim offer + assign ride only if still open/searching.
    const claimed = await query(
      `UPDATE ride_offers
       SET status = 'accepted', responded_at = SYSUTCDATETIME()
       OUTPUT INSERTED.ride_id, INSERTED.driver_id
       WHERE id = @p1 AND driver_id = @p2 AND status = 'pending'`,
      [req.params.offerId, req.user.id],
    );
    const offer = claimed.rows[0];
    if (!offer) {
      return res.status(409).json({ ok: false, error: 'offer_unavailable' });
    }

    const assigned = await query(
      `UPDATE rides
       SET status = 'accepted', driver_id = @p1, updated_at = SYSUTCDATETIME(),
           accepted_at = SYSUTCDATETIME()
       OUTPUT INSERTED.*
       WHERE id = @p2 AND status = 'searching' AND driver_id IS NULL`,
      [req.user.id, offer.ride_id],
    );
    const ride = assigned.rows[0];
    if (!ride) {
      // Ride already taken — roll this offer back to declined.
      await query(
        `UPDATE ride_offers SET status = 'declined', responded_at = SYSUTCDATETIME()
         WHERE id = @p1`,
        [req.params.offerId],
      );
      return res.status(409).json({ ok: false, error: 'ride_unavailable' });
    }

    // Reject all other pending offers for this ride.
    await query(
      `UPDATE ride_offers
       SET status = 'declined', responded_at = SYSUTCDATETIME()
       WHERE ride_id = @p1 AND driver_id <> @p2 AND status = 'pending'`,
      [ride.id, req.user.id],
    );

    res.json({
      ok: true,
      ride: {
        id: ride.id,
        status: ride.status,
        pickup: { lat: Number(ride.pickup_lat), lng: Number(ride.pickup_lng), address: ride.pickup_address },
        drop: { lat: Number(ride.drop_lat), lng: Number(ride.drop_lng), address: ride.drop_address },
        distance_km: ride.distance_km != null ? Number(ride.distance_km) : null,
        fare_estimate: ride.fare_estimate != null ? Number(ride.fare_estimate) : null,
        accepted_at: ride.accepted_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/driver/rides/offers/:offerId/decline — pass on this ride.
driverRideRoutes.post('/offers/:offerId/decline', async (req, res, next) => {
  try {
    const result = await query(
      `UPDATE ride_offers
       SET status = 'declined', responded_at = SYSUTCDATETIME()
       OUTPUT INSERTED.ride_id
       WHERE id = @p1 AND driver_id = @p2 AND status = 'pending'`,
      [req.params.offerId, req.user.id],
    );
    if (!result.rows[0]) {
      return res.status(409).json({ ok: false, error: 'offer_unavailable' });
    }
    // If ride still searching and no other pending offers, re-dispatch.
    const rideResult = await query(
      `SELECT * FROM rides WHERE id = @p1`,
      [result.rows[0].ride_id],
    );
    const ride = rideResult.rows[0];
    if (ride && ride.status === 'searching') {
      const pending = await query(
        `SELECT COUNT(*)::int AS c FROM ride_offers WHERE ride_id = @p1 AND status = 'pending'`,
        [ride.id],
      );
      if ((pending.rows[0]?.c ?? 0) === 0) {
        await dispatchRideOffers(ride).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/driver/rides — this driver's rides.
driverRideRoutes.get('/', async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const params = [req.user.id];
    let where = 'WHERE driver_id = @p1';
    if (status) {
      params.push(status);
      where += ` AND status = @p${params.length}`;
    }
    params.push(20);
    const result = await query(
      `SELECT * FROM rides ${where}
       ORDER BY created_at DESC
       OFFSET 0 ROWS FETCH NEXT @p${params.length} ROWS ONLY`,
      params,
    );
    res.json({ ok: true, rides: result.rows });
  } catch (err) {
    next(err);
  }
});

// POST /api/driver/rides/:id/status — arrived | in_progress | completed.
driverRideRoutes.post('/:id/status', async (req, res, next) => {
  try {
    const body = parseBody(rideStatusSchema, req.body);
    const found = await query('SELECT * FROM rides WHERE id = @p1', [req.params.id]);
    const ride = found.rows[0];
    if (!ride || ride.driver_id !== req.user.id) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }

    const allowed = {
      accepted: ['arrived', 'cancelled'],
      arrived: ['in_progress', 'cancelled'],
      in_progress: ['completed'],
    };
    const nextOk = allowed[ride.status] ?? [];
    if (!nextOk.includes(body.status)) {
      return res.status(409).json({ ok: false, error: 'invalid_transition' });
    }

    const updates = ['status = @p1', 'updated_at = SYSUTCDATETIME()'];
    const params = [body.status];
    if (body.status === 'completed') {
      updates.push('completed_at = SYSUTCDATETIME()');
      // Simple final fare = estimate (no surge/tolls in MVP).
      updates.push('fare_final = fare_estimate');
    }

    const updated = await query(
      `UPDATE rides SET ${updates.join(', ')}
       OUTPUT INSERTED.*
       WHERE id = @p2 AND driver_id = @p3`,
      [...params, ride.id, req.user.id],
    );
    if (!updated.rows[0]) {
      return res.status(409).json({ ok: false, error: 'invalid_transition' });
    }

    // Free driver presence slot after completion so matching works again.
    if (body.status === 'completed') {
      await query(
        `UPDATE driver_presence SET is_online = is_online, updated_at = SYSUTCDATETIME()
         WHERE driver_id = @p1`,
        [req.user.id],
      );
    }

    res.json({ ok: true, ride: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});

// POST /api/driver/rides/:id/ping — GPS heartbeat while on an active ride.
driverRideRoutes.post('/:id/ping', async (req, res, next) => {
  try {
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ ok: false, error: 'validation_failed' });
    }
    const found = await query(
      `SELECT id FROM rides WHERE id = @p1 AND driver_id = @p2
       AND status IN ('accepted', 'arrived', 'in_progress')`,
      [req.params.id, req.user.id],
    );
    if (!found.rows[0]) {
      return res.status(409).json({ ok: false, error: 'ride_not_active' });
    }
    await query(
      `MERGE driver_presence AS t
       USING (SELECT @p1 AS driver_id) AS s ON t.driver_id = s.driver_id
       WHEN MATCHED THEN
         UPDATE SET lat = @p2, lng = @p3, last_seen_at = SYSUTCDATETIME(),
                    updated_at = SYSUTCDATETIME()
       WHEN NOT MATCHED THEN
         INSERT (driver_id, is_online, lat, lng, last_seen_at)
         VALUES (@p1, 1, @p2, @p3, SYSUTCDATETIME());`,
      [req.user.id, lat, lng],
    );
    res.json({ ok: true, lat, lng });
  } catch (err) {
    next(err);
  }
});

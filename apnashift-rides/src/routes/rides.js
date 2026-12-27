// Passenger ride APIs: create, list, detail, cancel.
import { Router } from 'express';
import { query } from '../db.js';
import { requireAuth, requireRole } from '../auth.js';
import { config } from '../config.js';
import { haversineKm, estimateFare } from '../geo.js';
import { dispatchRideOffers } from '../matching.js';
import { createRideSchema, cancelRideSchema, listRidesSchema, parseBody } from '../validation.js';

export const ridesRoutes = Router();

function publicRide(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    passenger_id: row.passenger_id,
    driver_id: row.driver_id ?? null,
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
    fare_final: row.fare_final != null ? Number(row.fare_final) : null,
    cancel_reason: row.cancel_reason ?? null,
    cancelled_by: row.cancelled_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_at: row.accepted_at ?? null,
    completed_at: row.completed_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
  };
}

// POST /api/rides — passenger creates a ride (one open ride at a time).
ridesRoutes.post('/', requireAuth, requireRole('user'), async (req, res, next) => {
  try {
    const body = parseBody(createRideSchema, req.body);
    const distanceKm = haversineKm(
      { lat: body.pickup_lat, lng: body.pickup_lng },
      { lat: body.drop_lat, lng: body.drop_lng },
    );
    if (distanceKm > 500) {
      return res.status(400).json({ ok: false, error: 'distance_too_far' });
    }
    const fare = estimateFare(distanceKm, {
      base: config.fareBaseRs,
      perKm: config.farePerKmRs,
      min: config.fareMinRs,
    });

    let inserted;
    try {
      inserted = await query(
        `INSERT INTO rides (passenger_id, status, pickup_lat, pickup_lng, pickup_address,
                            drop_lat, drop_lng, drop_address, distance_km, fare_estimate)
         OUTPUT INSERTED.*
         VALUES (@p1, 'searching', @p2, @p3, @p4, @p5, @p6, @p7, @p8, @p9)`,
        [
          req.user.id,
          body.pickup_lat,
          body.pickup_lng,
          body.pickup_address,
          body.drop_lat,
          body.drop_lng,
          body.drop_address,
          Math.round(distanceKm * 100) / 100,
          fare,
        ],
      );
    } catch (err) {
      // Unique filtered index: passenger already has an open ride.
      if (err.code === '23505' || /uq_rides_open_passenger/i.test(err.message ?? '')) {
        return res.status(409).json({ ok: false, error: 'active_ride_exists' });
      }
      throw err;
    }

    const ride = inserted.rows[0];
    const dispatch = await dispatchRideOffers(ride).catch((err) => {
      console.error('[rides] dispatch failed:', err.message);
      return { offered: 0, drivers: [] };
    });

    res.status(201).json({
      ok: true,
      ride: publicRide(ride),
      matched_drivers: dispatch.offered,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/rides — passenger's own rides (or admin all with ?all=1).
ridesRoutes.get('/', requireAuth, async (req, res, next) => {
  try {
    const parsed = listRidesSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: 'validation_failed' });
    }
    const { status, limit = 20 } = parsed.data;
    const wantAll = req.query.all === '1' && req.user.role === 'admin';

    const params = [];
    let where = '';
    if (wantAll) {
      // admin: optional status filter only
    } else if (req.user.role === 'driver') {
      params.push(req.user.id);
      where = 'WHERE driver_id = @p1';
    } else {
      params.push(req.user.id);
      where = 'WHERE passenger_id = @p1';
    }
    if (status) {
      params.push(status);
      where += where ? ` AND status = @p${params.length}` : `WHERE status = @p${params.length}`;
    }
    params.push(limit);

    const result = await query(
      `SELECT * FROM rides ${where} ORDER BY created_at DESC OFFSET 0 ROWS FETCH NEXT @p${params.length} ROWS ONLY`,
      params,
    );
    res.json({ ok: true, rides: result.rows.map(publicRide) });
  } catch (err) {
    next(err);
  }
});

// GET /api/rides/:id — owner passenger, assigned driver, or admin.
ridesRoutes.get('/:id', requireAuth, async (req, res, next) => {
  try {
    const result = await query('SELECT * FROM rides WHERE id = @p1', [req.params.id]);
    const ride = result.rows[0];
    if (!ride) return res.status(404).json({ ok: false, error: 'not_found' });

    const isOwner = ride.passenger_id === req.user.id;
    const isDriver = ride.driver_id && ride.driver_id === req.user.id;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (!isOwner && !isDriver && !isAdmin) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }
    res.json({ ok: true, ride: publicRide(ride) });
  } catch (err) {
    next(err);
  }
});

// POST /api/rides/:id/cancel — passenger (before completion) or driver (active).
ridesRoutes.post('/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const body = parseBody(cancelRideSchema, req.body);
    const found = await query('SELECT * FROM rides WHERE id = @p1', [req.params.id]);
    const ride = found.rows[0];
    if (!ride) return res.status(404).json({ ok: false, error: 'not_found' });

    const isPassenger = ride.passenger_id === req.user.id;
    const isDriver = ride.driver_id && ride.driver_id === req.user.id;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (!isPassenger && !isDriver && !isAdmin) {
      return res.status(404).json({ ok: false, error: 'not_found' });
    }
    if (!['searching', 'accepted', 'arrived', 'in_progress'].includes(ride.status)) {
      return res.status(409).json({ ok: false, error: 'invalid_transition' });
    }

    const cancelledBy = isAdmin ? 'admin' : isDriver ? 'driver' : 'passenger';
    const updated = await query(
      `UPDATE rides
       SET status = 'cancelled', cancel_reason = @p1, cancelled_by = @p2,
           driver_id = NULL, updated_at = SYSUTCDATETIME(), cancelled_at = SYSUTCDATETIME()
       OUTPUT INSERTED.*
       WHERE id = @p3 AND status IN ('searching', 'accepted', 'arrived', 'in_progress')`,
      [body.reason, cancelledBy, ride.id],
    );
    if (!updated.rows[0]) {
      return res.status(409).json({ ok: false, error: 'invalid_transition' });
    }
    // Drop pending offers so drivers stop seeing it.
    await query(
      `UPDATE ride_offers SET status = 'expired', responded_at = SYSUTCDATETIME()
       WHERE ride_id = @p1 AND status = 'pending'`,
      [ride.id],
    );
    res.json({ ok: true, ride: publicRide(updated.rows[0]) });
  } catch (err) {
    next(err);
  }
});

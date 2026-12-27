// OpenStreetMap proxy (/api/geo/...). All routes require auth (any role) so
// the free-but-policed upstreams (Nominatim, OSRM) cannot be burned
// anonymously. Geocode + routing stay server-side — the tile upstream host
// is the only URL a browser ever sees, and that too via our own
// /api/geo/tiles proxy. Never log an upstream URL.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { geoAutocompleteSchema, geoRouteSchema, parseQuery } from '../validation/geo.js';
import { osmAutocomplete, osmRoute, osmTileTemplate, OSM_TILE_ATTRIBUTION } from '../services/osm.js';
import { staleAfterMs, offlineAfterMs } from '../services/tracking.js';
import { config } from '../config.js';

export const geoRoutes = Router();

// Autocomplete + routing are policed upstreams: dedicated limiter on top of
// the global /api limiter. Config (1 req/page) uses the global limiter only.
const geoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { ok: false, error: 'too_many_attempts' },
});

// GET /api/geo/config — tile template (fetched at runtime so HTML/JS never
// hard-codes a host) + server tracking thresholds (no badge drift).
// OpenStreetMap needs no key, so `osm.enabled` is always true; the template
// goes through OUR server (/api/geo/tiles) unless MAP_TILES_ENABLED=false,
// in which case the browser talks to CARTO directly (still OSM data).
geoRoutes.get('/config', requireAuth, async (req, res, next) => {
  try {
    const proxied = config.mapTilesEnabled;
    // Never tile.openstreetmap.org — OSM 403-blocks apps under its usage policy.
    const origin = `${req.protocol}://${req.get('host')}`;
    res.json({
      ok: true,
      osm: { enabled: true },
      tiles: {
        template: proxied
          ? `${origin}/api/geo/tiles/{z}/{x}/{y}.png`
          : osmTileTemplate(),
        attribution: OSM_TILE_ATTRIBUTION,
      },
      thresholds: {
        stale_after_ms: staleAfterMs(),
        offline_after_ms: offlineAfterMs(),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/geo/autocomplete?text=MG+Road&limit=5 — address suggestions.
geoRoutes.get('/autocomplete', requireAuth, geoLimiter, async (req, res, next) => {
  try {
    const { text, limit, lat, lng } = parseQuery(geoAutocompleteSchema, req.query);
    const results = await osmAutocomplete(
      text,
      limit,
      lat !== undefined && lng !== undefined ? { lat, lng } : null,
    );
    res.json({ ok: true, results });
  } catch (err) {
    next(err);
  }
});

// GET /api/geo/route?pickup_lat=&pickup_lng=&drop_lat=&drop_lng= — driving
// route for the tracking map polyline (distance + duration + geometry).
geoRoutes.get('/route', requireAuth, geoLimiter, async (req, res, next) => {
  try {
    const q = parseQuery(geoRouteSchema, req.query);
    const route = await osmRoute(
      { lat: q.pickup_lat, lng: q.pickup_lng },
      { lat: q.drop_lat, lng: q.drop_lng },
    );
    res.json({ ok: true, ...route });
  } catch (err) {
    next(err);
  }
});

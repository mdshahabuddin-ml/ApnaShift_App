// GET /api/geo/tiles/:z/:x/:y.png — map tiles via the server (the CARTO/OSM
// upstream host stays server-side, never in HTML/JS). Public: a map must
// render before login too (booking page, tracking). Mounted BEFORE the
// global /api limiter in app.js — one map view loads 20-40 tiles, which the
// 100-per-15-min API limit would block — with its own generous per-IP limiter
// instead.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { fetchOsmTile, isValidTile } from '../services/osm.js';

export const geoTileRoutes = Router();

const tileLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.TILE_RATE_LIMIT_MAX ?? 3000),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { ok: false, error: 'too_many_requests' },
});

geoTileRoutes.get('/:z/:x/:y.png', tileLimiter, async (req, res, next) => {
  const [z, x, y] = [req.params.z, req.params.x, req.params.y].map((v) => (/^\d+$/.test(v) ? Number(v) : NaN));
  if (!isValidTile(z, x, y)) return res.status(404).json({ ok: false, error: 'not_found' });
  try {
    const tile = await fetchOsmTile(z, x, y);
    res.set({
      'Content-Type': tile.type,
      'Cache-Control': 'public, max-age=86400', // browsers re-use tiles for a day
      // helmet defaults CORP to same-origin; the app/website may load the
      // API from another origin (LAN IP, tunnel), so tiles must be embeddable.
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Tile-Cache': tile.cached ? 'HIT' : 'MISS',
    });
    res.send(tile.buf);
  } catch (err) {
    next(err);
  }
});

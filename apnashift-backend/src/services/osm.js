// OpenStreetMap stack (keyless) — the retired Geoapify integration:
//   geocoding -> Nominatim (https://nominatim.openstreetmap.org) — OSM's own geocoder
//   routing   -> OSRM      (https://router.project-osrm.org)     — OSM data
//   map tiles -> CARTO     (basemaps.cartocdn.com)               — OSM data, raster
// None of the three needs an API key, so no secret is ever put on a URL,
// logged, or shipped to a browser. Everything still happens inside this
// module and is sanitised to { formatted, lat, lng } / route summary +
// geometry, so no provider internals reach a client. Callers inject `fetchFn`
// in tests — the real network is never hit from the test suite.
import { config } from '../config.js';

const NOMINATIM_SEARCH = 'https://nominatim.openstreetmap.org/search';
const OSRM_ROUTE = 'https://router.project-osrm.org/route/v1/driving';
const CARTO_TILE = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png';
// CARTO serves the same OSM data from a/b/c/d — rotate so one view spreads.
const TILE_SUBDOMAINS = ['a', 'b', 'c', 'd'];
// Nominatim's usage policy asks for an identifying UA (no key exists).
const USER_AGENT = 'ApnaShift/1.0 (+https://apnashift.in; support@apnashift.in)';
const UPSTREAM_TIMEOUT_MS = 20000;
const TILE_TIMEOUT_MS = 15000;
// Cold DNS/TLS on a flaky line can blow past the timeout on the FIRST call to
// an origin, so one quick retry before we report an outage.
const RETRY_DELAY_MS = 300;
const osmHeaders = { 'User-Agent': USER_AGENT, Accept: 'application/json' };

function upstreamError(message, status = 502) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// fetchFn wrapper: retries once on a NETWORK failure only (an HTTP status is
// a real answer — no point asking twice). A fresh timeout signal is built per
// attempt, otherwise a timed-out attempt would hand an aborted signal to the
// retry and make it fail instantly. Last error is rethrown.
async function upstreamFetch(url, { headers, timeoutMs }, fetchFn, tries = 2) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      return await fetchFn(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      lastErr = err;
      if (attempt < tries - 1) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Nominatim usage policy: max 1 request/second per client. Queue calls so a
// burst of keystrokes cannot trip the policy (and get the IP blocked).
// Interval is 0 in tests (NOMINATIM_MIN_INTERVAL_MS in tests/setup.js).
// ---------------------------------------------------------------------------
let nextNominatimAt = 0;
async function nominatimSlot() {
  const gap = config.nominatimMinIntervalMs;
  if (!(gap > 0)) return;
  const now = Date.now();
  const at = Math.max(now, nextNominatimAt);
  nextNominatimAt = at + gap;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
}

// Match levels that are an AREA, not a pinpoint. Nominatim's `type` is far
// more granular than Geoapify's result_type, so both `type` and `class`
// decide. Clients must not treat an AREA match as an exact spot — e.g. a
// mistyped college name + PIN returns only the PIN area's centre, km away.
const AREA_TYPES = new Set([
  'city', 'town', 'village', 'hamlet', 'suburb', 'neighbourhood', 'quarter',
  'borough', 'postcode', 'county', 'state', 'province', 'region',
  'district', 'country', 'nation', 'island', 'administrative', 'locality',
  'municipality', 'precinct', 'city_block', 'department', 'canton', 'parish',
  'unknown',
]);
const AREA_CLASSES = new Set(['boundary', 'administrative', 'continent']);

function isAreaResult(r) {
  const type = String(r?.type ?? r?.addresstype ?? '').toLowerCase();
  const cls = String(r?.class ?? '').toLowerCase();
  if (AREA_TYPES.has(type)) return true;
  if (AREA_CLASSES.has(cls)) return true;
  // class "place" = a named location with no building/street under it
  // (locality, region, neighbourhood...) — its centre, not a doorway.
  return cls === 'place';
}

// Exported for callers that need to reason about match levels; the booking
// UI only ever consumes the derived `precise` flag.
export const AREA_RESULT_TYPES = AREA_TYPES;

// Haversine in metres — used to honour the proximity bias Nominatim itself
// has no parameter for (Geoapify had `bias=proximity:`).
function metresBetween(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(h));
}

// Address suggestions. Returns only { formatted, lat, lng, result_type,
// precise } — display_name / category / boundingbox never leak.
export async function osmAutocomplete(text, limit = 5, bias = null, fetchFn = fetch) {
  const wantsBias = !!(bias && Number.isFinite(bias.lat) && Number.isFinite(bias.lng));
  // With a bias we over-fetch a little so the local re-rank still has rows.
  const requested = Math.min(40, wantsBias ? Math.max(limit, 10) : limit);
  const params = new URLSearchParams({
    format: 'jsonv2',
    q: text,
    limit: String(requested),
    countrycodes: 'in',
    addressdetails: '0',
    namedetails: '0',
    extratags: '0',
  });
  await nominatimSlot();
  let res;
  try {
    res = await upstreamFetch(
      `${NOMINATIM_SEARCH}?${params.toString()}`,
      { headers: osmHeaders, timeoutMs: UPSTREAM_TIMEOUT_MS },
      fetchFn,
    );
  } catch {
    throw upstreamError('osm_upstream_unreachable');
  }
  if (!res.ok) throw upstreamError('osm_geocode_error');
  const data = await res.json();
  const rows = (Array.isArray(data) ? data : [])
    .filter((r) => Number.isFinite(Number(r?.lat)) && Number.isFinite(Number(r?.lon)))
    .slice(0, requested)
    .map((r) => {
      const type = String(r.type ?? r.addresstype ?? r.category ?? '').toLowerCase() || null;
      return {
        formatted: r.display_name ?? text,
        lat: Number(r.lat),
        lng: Number(r.lon),
        result_type: type,
        precise: !isAreaResult(r),
      };
    });
  if (wantsBias) rows.sort((a, b) => metresBetween(a, bias) - metresBetween(b, bias));
  return rows.slice(0, limit);
}

// Driving route pickup -> drop. Returns distance/duration plus a decimated
// geometry (OSRM returns the full line; we cap it at 200 points for the
// Leaflet polyline / SSE payload).
export async function osmRoute(pickup, drop, fetchFn = fetch) {
  const waypoints = `${pickup.lng},${pickup.lat};${drop.lng},${drop.lat}`;
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'geojson',
    alternatives: 'false',
    steps: 'false',
  });
  let res;
  try {
    res = await upstreamFetch(
      `${OSRM_ROUTE}/${waypoints}?${params.toString()}`,
      { headers: osmHeaders, timeoutMs: UPSTREAM_TIMEOUT_MS },
      fetchFn,
    );
  } catch {
    throw upstreamError('osm_upstream_unreachable');
  }
  if (!res.ok) throw upstreamError('osm_route_error');
  const data = await res.json();
  const route = Array.isArray(data?.routes) ? data.routes[0] : null;
  // OSRM answers 200 with {code:'NoRoute'} for unreachable pairs — the UI
  // falls back to a straight line, so that is not an upstream failure.
  if (!route || (data.code && data.code !== 'Ok')) throw upstreamError('no_route', 422);
  const coords = route?.geometry?.coordinates ?? [];
  const line = coords
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map(([lng, lat]) => ({ lat, lng }));
  // Decimate to max 200 points so the SSE/poll payloads stay small.
  const step = line.length > 200 ? Math.ceil(line.length / 200) : 1;
  const geometry = line.filter((_, i) => i % step === 0 || i === line.length - 1);
  return {
    distance_m: Number.isFinite(route.distance) ? Math.round(route.distance) : null,
    duration_s: Number.isFinite(route.duration) ? Math.round(route.duration) : null,
    geometry,
  };
}

// Attribution string clients must show when these tiles are on screen.
export const OSM_TILE_ATTRIBUTION = '© OpenStreetMap contributors © CARTO';

// Direct CARTO template — only used when the server-side proxy is switched
// off (MAP_TILES_ENABLED=false). Keyless, so it is safe to hand to a browser.
export function osmTileTemplate() {
  return CARTO_TILE;
}

// ---------------------------------------------------------------------------
// Server-side tile proxy: the browser loads /api/geo/tiles/{z}/{x}/{y}.png
// from OUR origin and the upstream host is only ever contacted from here —
// one origin to cache, throttle and monitor. Replaces both the Geoapify key
// template and direct tile.openstreetmap.org, which OSM 403-blocks with an
// "Access blocked" image under its tile usage policy.
// Small in-memory LRU so repeat views don't re-fetch the same tiles.
// ---------------------------------------------------------------------------
export const TILE_MAX_ZOOM = 20;
const TILE_CACHE_MAX = 600; // ~8 MB at ~14 KB/tile
const tileCache = new Map(); // key -> { buf, type }

// Valid slippy-map coordinates only (no arbitrary upstream URLs).
export function isValidTile(z, x, y) {
  if (![z, x, y].every((n) => Number.isInteger(n) && n >= 0)) return false;
  if (z > TILE_MAX_ZOOM) return false;
  const max = 2 ** z;
  return x < max && y < max;
}

export function clearTileCache() {
  tileCache.clear();
}

// Returns { buf, type, cached } or throws { status } (503 proxy off, 502 upstream).
export async function fetchOsmTile(z, x, y, fetchFn = fetch) {
  if (!config.mapTilesEnabled) {
    throw upstreamError('tiles_disabled', 503);
  }
  const key = `${z}/${x}/${y}`;
  const hit = tileCache.get(key);
  if (hit) {
    tileCache.delete(key); // LRU: move to newest
    tileCache.set(key, hit);
    return { ...hit, cached: true };
  }
  const sub = TILE_SUBDOMAINS[(x + y) % TILE_SUBDOMAINS.length];
  const url = `https://${sub}.basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`;
  let res;
  try {
    res = await upstreamFetch(
      url,
      { headers: { 'User-Agent': USER_AGENT }, timeoutMs: TILE_TIMEOUT_MS },
      fetchFn,
    );
  } catch {
    throw upstreamError('tile_upstream_unreachable');
  }
  if (!res.ok) throw upstreamError(`tile_upstream_${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get('content-type') || 'image/png';
  tileCache.set(key, { buf, type });
  if (tileCache.size > TILE_CACHE_MAX) tileCache.delete(tileCache.keys().next().value);
  return { buf, type, cached: false };
}

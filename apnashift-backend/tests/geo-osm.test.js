// Nominatim geocode + OSRM route (OpenStreetMap stack) — fake fetch only,
// so the suite never touches the real keyless upstreams.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { config } from '../src/config.js';
import { osmAutocomplete, osmRoute } from '../src/services/osm.js';

function jsonResponse(body, status = 200) {
  return async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
}

let savedInterval;
beforeEach(() => {
  savedInterval = config.nominatimMinIntervalMs;
  config.nominatimMinIntervalMs = 0; // no queueing delay in tests
});
afterEach(() => {
  config.nominatimMinIntervalMs = savedInterval;
});

describe('osmAutocomplete', () => {
  it('maps Nominatim rows to { formatted, lat, lng, result_type, precise }', async () => {
    const f = vi.fn(
      jsonResponse([
        { display_name: 'World Trade Park, Jaipur, Rajasthan', lat: '26.8206', lon: '75.7873', type: 'attraction', class: 'tourism' },
        { display_name: 'Jaipur, Rajasthan, India', lat: '26.9124', lon: '75.7873', type: 'city', class: 'place' },
      ]),
    );
    const out = await osmAutocomplete('world trade park', 5, null, f);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      formatted: 'World Trade Park, Jaipur, Rajasthan',
      lat: 26.8206,
      lng: 75.7873,
      result_type: 'attraction',
      precise: true,
    });
    // A city/postcode match is an AREA — clients must not treat it as a spot.
    expect(out[1].precise).toBe(false);
    // No key is ever put on the URL, and it stays an India-filtered search.
    const url = f.mock.calls[0][0];
    expect(url).toContain('nominatim.openstreetmap.org/search');
    expect(url).toContain('countrycodes=in');
    expect(url).not.toContain('apiKey');
    expect(f.mock.calls[0][1].headers['User-Agent']).toContain('ApnaShift');
  });

  it('drops malformed rows, honours limit, and ranks by proximity bias', async () => {
    const f = vi.fn(
      jsonResponse([
        { display_name: 'far away', lat: '30.0', lon: '77.0', type: 'road', class: 'highway' },
        { display_name: 'near', lat: '26.92', lon: '75.79', type: 'road', class: 'highway' },
        { display_name: 'broken', lat: 'not-a-number', lon: '75.0', type: 'road', class: 'highway' },
      ]),
    );
    const out = await osmAutocomplete('MG Road', 1, { lat: 26.9124, lng: 75.7873 }, f);
    expect(out).toHaveLength(1);
    expect(out[0].formatted).toBe('near');
    // bias -> the nearer row is requested for (Nominatim has no bias param,
    // so we over-fetch and re-rank locally).
    expect(f.mock.calls[0][0]).toContain('limit=10');
  });

  it('non-2xx upstream -> 502 with a stable code (no URL leaked)', async () => {
    const f = vi.fn(jsonResponse({}, 429));
    const err = await osmAutocomplete('Jaipur', 5, null, f).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toBe('osm_geocode_error');
    expect(err.message).not.toContain('nominatim');
  });
});

describe('osmRoute', () => {
  it('returns distance, duration and a decimated [lat,lng] geometry', async () => {
    const coordinates = Array.from({ length: 500 }, (_, i) => [75.7 + i * 0.001, 26.9 + i * 0.001]);
    const f = vi.fn(
      jsonResponse({
        code: 'Ok',
        routes: [{ distance: 1234.5, duration: 300.4, geometry: { coordinates } }],
      }),
    );
    const out = await osmRoute({ lat: 26.9, lng: 75.7 }, { lat: 27.4, lng: 75.9 }, f);
    expect(out.distance_m).toBe(1235);
    expect(out.duration_s).toBe(300);
    expect(out.geometry.length).toBeLessThanOrEqual(200);
    expect(out.geometry[0]).toEqual({ lat: 26.9, lng: 75.7 });
    // OSRM takes lon,lat — waypoints must not be swapped.
    expect(f.mock.calls[0][0]).toContain('driving/75.7,26.9;75.9,27.4');
    expect(f.mock.calls[0][0]).not.toContain('apiKey');
  });

  it('OSRM NoRoute -> 422 no_route (frontend falls back to a straight line)', async () => {
    const f = vi.fn(jsonResponse({ code: 'NoRoute', routes: [] }));
    const err = await osmRoute({ lat: 26.9, lng: 75.7 }, { lat: 27.4, lng: 75.9 }, f).catch((e) => e);
    expect(err.status).toBe(422);
    expect(err.message).toBe('no_route');
  });

  it('upstream down -> 502 osm_upstream_unreachable', async () => {
    const f = vi.fn(async () => { throw new Error('boom'); });
    const err = await osmRoute({ lat: 26.9, lng: 75.7 }, { lat: 27.4, lng: 75.9 }, f).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toBe('osm_upstream_unreachable');
  });
});

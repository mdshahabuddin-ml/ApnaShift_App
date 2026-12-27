// Map tile proxy (OpenStreetMap data via server) — no real network: fake fetch only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { config } from '../src/config.js';
import { signToken } from '../src/utils/jwt.js';
import { isValidTile, fetchOsmTile, clearTileCache } from '../src/services/osm.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    return {
      ok: status === 200,
      status,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => PNG,
    };
  };
  fn.calls = calls;
  return fn;
}

let savedEnabled;
beforeEach(() => {
  savedEnabled = config.mapTilesEnabled;
  config.mapTilesEnabled = true;
  clearTileCache();
});
afterEach(() => {
  config.mapTilesEnabled = savedEnabled;
});

describe('tile coordinates', () => {
  it('accepts valid slippy-map tiles only', () => {
    expect(isValidTile(0, 0, 0)).toBe(true);
    expect(isValidTile(13, 5872, 3428)).toBe(true);
    expect(isValidTile(13, 8192, 0)).toBe(false); // x >= 2^z
    expect(isValidTile(21, 0, 0)).toBe(false); // above max zoom
    expect(isValidTile(3, -1, 0)).toBe(false);
    expect(isValidTile(3, 1.5, 0)).toBe(false);
  });
});

describe('fetchOsmTile', () => {
  it('fetches keyless CARTO tiles (OSM data), then serves from cache', async () => {
    const f = fakeFetch();
    const a = await fetchOsmTile(13, 5872, 3428, f);
    const b = await fetchOsmTile(13, 5872, 3428, f);
    expect(a).toMatchObject({ type: 'image/png', cached: false });
    expect(b.cached).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toContain('basemaps.cartocdn.com/rastertiles/voyager/');
    // Keyless stack: no key on the URL, and never tile.openstreetmap.org
    // (OSM 403-blocks apps under its tile usage policy).
    expect(f.calls[0]).not.toContain('apiKey');
    expect(f.calls[0]).not.toContain('openstreetmap.org');
    expect(f.calls[0]).not.toContain('geoapify');
  });
  it('proxy off -> 503; upstream failure -> 502 without leaking the URL', async () => {
    config.mapTilesEnabled = false;
    await expect(fetchOsmTile(1, 0, 0, fakeFetch())).rejects.toMatchObject({ status: 503 });
    config.mapTilesEnabled = true;
    const err = await fetchOsmTile(1, 0, 0, fakeFetch(401)).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).not.toContain('cartocdn.com');
  });
});

describe('GET /api/geo/tiles/:z/:x/:y.png', () => {
  it('invalid coordinates -> 404 (no upstream call)', async () => {
    expect((await request(app).get('/api/geo/tiles/25/0/0.png')).status).toBe(404);
    expect((await request(app).get('/api/geo/tiles/2/9/0.png')).status).toBe(404);
    expect((await request(app).get('/api/geo/tiles/a/b/c.png')).status).toBe(404);
  });
  it('proxy disabled -> 503 (frontend then loads CARTO tiles directly)', async () => {
    config.mapTilesEnabled = false;
    expect((await request(app).get('/api/geo/tiles/1/0/0.png')).status).toBe(503);
  });
  it('is not throttled by the 100-request global API limiter', async () => {
    config.mapTilesEnabled = false;
    // 120 quick tile requests: all reach the tile route (503 here), none 429.
    const codes = new Set();
    for (let i = 0; i < 120; i += 1) {
      codes.add((await request(app).get(`/api/geo/tiles/7/${i}/1.png`)).status);
    }
    expect([...codes]).toEqual([503]);
  });
});

describe('GET /api/geo/config', () => {
  it('points clients at the proxy and never exposes an upstream host or key', async () => {
    const tok = signToken({ id: '11111111-1111-4111-8111-111111111111', role: 'user' });
    const res = await request(app).get('/api/geo/config').set('Authorization', `Bearer ${tok}`);
    expect(res.status).toBe(200);
    expect(res.body.osm.enabled).toBe(true);
    expect(res.body.tiles.template).toMatch(/\/api\/geo\/tiles\/\{z\}\/\{x\}\/\{y\}\.png$/);
    expect(res.body.tiles.attribution).toContain('OpenStreetMap');
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('geoapify');
    expect(body).not.toContain('apiKey');
    expect(body).not.toContain('openstreetmap.org');
  });
  it('proxy off -> direct keyless CARTO template (map still renders)', async () => {
    config.mapTilesEnabled = false;
    const tok = signToken({ id: '11111111-1111-4111-8111-111111111111', role: 'user' });
    const res = await request(app).get('/api/geo/config').set('Authorization', `Bearer ${tok}`);
    expect(res.status).toBe(200);
    expect(res.body.tiles.template).toContain('basemaps.cartocdn.com');
    expect(res.body.tiles.template).not.toContain('/api/geo/tiles/');
  });
});

// MS SQL Server verification tests. Live-connection tests run only when
// MSSQL_* env is set (local SSMS instance); config unit tests always run.
// NOTE: local Express instances ship with TCP/Named Pipes OFF (shared memory
// only), so Node (tedious/TCP) cannot connect until TCP is enabled + the
// service is restarted with admin rights. Until then the live tests fail
// honestly with mssql_unreachable — PostgreSQL remains the live database.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/app.js';
import { isMssqlConfigured, mssqlConfig, mssqlTarget } from '../src/mssql/config.js';
import { hasTestDb, makeTestClient, applyTestSchema } from './helpers/db.js';

const HAS_MSSQL_ENV = !!(process.env.MSSQL_USER && process.env.MSSQL_PASSWORD);
const describeLive = HAS_MSSQL_ENV ? describe : describe.skip;
const client = hasTestDb ? makeTestClient() : null;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

describe('mssql config (no connection needed)', () => {
  it('target summary exposes names only, never secrets', () => {
    const t = mssqlTarget();
    expect(t.database).toBeTruthy();
    expect(JSON.stringify(t)).not.toContain(process.env.MSSQL_PASSWORD ?? 'no-such-secret');
  });

  it('mssqlConfig refuses without credentials', () => {
    const savedU = process.env.MSSQL_USER;
    const savedP = process.env.MSSQL_PASSWORD;
    delete process.env.MSSQL_USER;
    delete process.env.MSSQL_PASSWORD;
    expect(isMssqlConfigured()).toBe(false);
    expect(() => mssqlConfig()).toThrow();
    if (savedU) process.env.MSSQL_USER = savedU;
    if (savedP) process.env.MSSQL_PASSWORD = savedP;
  });
});

// /health is super_admin-only (exposes server/db names) — mint a token first.
describeLive('mssql live connection', () => {
  let token = null;

  beforeAll(async () => {
    await applyTestSchema(client, root);
    const phone = '9999123401';
    const hash = await bcrypt.hash('admin-pass-123', 4);
    await client.query('DELETE FROM admins WHERE phone = $1', [phone]);
    await client.query(
      `INSERT INTO admins (name, phone, password_hash, role)
       VALUES ($1, $2, $3, 'super_admin')`,
      ['Mssql Health', phone, hash],
    );
    const res = await request(app)
      .post('/api/admin/login')
      .send({ phone, password: 'admin-pass-123' });
    expect(res.status).toBe(200);
    token = res.body.token;
  }, 30000);

  it('GET /api/mssql/health — read-only server + table check', async () => {
    const res = await request(app)
      .get('/api/mssql/health')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.database).toBe(process.env.MSSQL_DATABASE ?? 'ApnaShift');
    expect(typeof res.body.user_tables).toBe('number');
  }, 30000);
});

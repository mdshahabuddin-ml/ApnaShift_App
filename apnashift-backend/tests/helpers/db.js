// Shared helper for DB integration tests: apply schema + migrations + seed,
// truncate after each test. Mode decided by tests/setup.js (runs before test
// file imports — see vitest.config.js setupFiles) AND mirrored here (this
// module must agree with setup.js or the app and the helper would use two
// different engines):
//   MSSQL_* creds present (local .env)  -> mssql against ApnaShiftDB_test
//   else TEST_DATABASE_URL set (CI)     -> pg against that URL
//   else                                -> no DB (suites skip via hasTestDb)
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createMssqlPool, mssqlQuery } from '../../src/mssql/db.js';
import { monitoringIdle } from '../../src/services/monitoring.js';

export const testDbMode = process.env.MSSQL_USER
  ? 'mssql'
  : process.env.TEST_DATABASE_URL
    ? 'pg'
    : 'none';
export const hasTestDb = testDbMode !== 'none';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function makeTestClient() {
  if (testDbMode === 'pg') {
    return new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  }
  if (testDbMode === 'mssql') {
    return new MssqlTestClient();
  }
  throw new Error('makeTestClient: no test database configured (hasTestDb is false)');
}

// ---------------------------------------------------------------- mssql mode
// PG blocks a schema-load (schema.sql / DROP-all DO $$) must NOT be translated
// — the T-SQL equivalents live in db/mssql/*.sql. Detect them and run the
// guarded batches raw instead. seed.sql has none of these markers, so it goes
// through the normal translate path (MERGE DO NOTHING keeps custom rates).
const PG_SCHEMA_BLOB = /pg_tables|DO \$\$|CREATE EXTENSION|ApnaShift MVP schema/;

let schemaChecked = false;
let fkMetaCache = null;

async function ensureMssqlSchema() {
  // Schema is fully guarded (IF NOT EXISTS / OBJECT_ID) — run once per process.
  if (schemaChecked) return;
  // >=20 tables alone is NOT enough: an older test DB already satisfies that
  // while missing newer migrations (009-013). Sentinel = table created by the
  // NEWEST table-creating migration PLUS the Phase L column state (014 relaxes
  // notifications.booking_id). When you add a migration that creates tables OR
  // relaxes a guarded column, extend this probe so stale test DBs re-apply the
  // (idempotent) files below.
  const probe = await mssqlQuery(
    `SELECT (SELECT COUNT(*) FROM sys.tables) AS n,
            CASE WHEN OBJECT_ID('notification_templates', 'U') IS NOT NULL
                  AND COLUMNPROPERTY(OBJECT_ID('notifications'), 'booking_id', 'AllowsNull') = 1
                  AND COL_LENGTH('bookings', 'price_breakdown') IS NOT NULL
                  AND OBJECT_ID('system_alerts', 'U') IS NOT NULL
                  AND EXISTS (SELECT 1 FROM sys.check_constraints
                               WHERE parent_object_id = OBJECT_ID('admin_settings')
                               AND definition LIKE '%pricing%')
                  AND OBJECT_ID('account_security_questions', 'U') IS NOT NULL
                  AND OBJECT_ID('password_reset_tokens', 'U') IS NOT NULL
                  AND COL_LENGTH('users', 'email') IS NOT NULL
                  AND OBJECT_ID('rides', 'U') IS NOT NULL
                  AND OBJECT_ID('driver_presence', 'U') IS NOT NULL
                  AND OBJECT_ID('ride_offers', 'U') IS NOT NULL
                 THEN 1 ELSE 0 END AS sentinel`,
  );
  if (Number(probe.recordset[0].n) >= 20 && Number(probe.recordset[0].sentinel) === 1) {
    schemaChecked = true;
    return;
  }
  const dir = path.join(ROOT, 'db', 'mssql');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const text = await readFile(path.join(dir, f), 'utf8');
    for (const batch of text.split(/^GO\s*$/mi)) {
      const s = batch.trim();
      if (s) await mssqlQuery(s); // raw — never through the translator
    }
  }
  schemaChecked = true;
}

async function fkMeta() {
  if (fkMetaCache) return fkMetaCache;
  const pool = await lazyPool();
  const fk = await pool.query(
    "SELECT OBJECT_NAME(parent_object_id) AS child, OBJECT_NAME(referenced_object_id) AS parent FROM sys.foreign_keys WHERE parent_object_id <> referenced_object_id",
  );
  const referers = new Map(); // parent -> Set(child that references it)
  for (const row of fk.rows) {
    if (!referers.has(row.parent)) referers.set(row.parent, new Set());
    referers.get(row.parent).add(row.child);
  }
  const ids = await pool.query('SELECT OBJECT_NAME(object_id) AS t FROM sys.identity_columns');
  const identity = new Set(ids.rows.map((r) => r.t));
  fkMetaCache = { referers, identity };
  return fkMetaCache;
}

let sharedPool = null;
function lazyPool() {
  if (!sharedPool) sharedPool = createMssqlPool();
  return sharedPool;
}

// TRUNCATE t1, t2 ... [RESTART IDENTITY] [CASCADE] is not T-SQL, and DELETE
// does not cascade the way PG's TRUNCATE ... CASCADE does. Emulate: expand the
// table set transitively to every table that REFERENCES a listed table (PG
// truncates those too — e.g. admins cascade-wipes platform_settings via
// updated_by, bookings wipes commission_history), delete children before
// parents, then reseed identity columns.
async function truncateViaDelete(text, pool) {
  const m = /^TRUNCATE\s+(?:TABLE\s+)?([\s\S]+)$/i.exec(text);
  if (!m) throw new Error('truncate: unparsable — ' + text.slice(0, 120));
  const listed = m[1]
    .replace(/\bRESTART\s+IDENTITY\b/gi, '')
    .replace(/\bCASCADE\b/gi, '')
    .replace(/\bRESTRICT\b/gi, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const identRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
  for (const t of listed) {
    if (!identRe.test(t)) throw new Error('truncate: bad identifier — ' + t);
  }
  if (!listed.length) throw new Error('truncate: no tables in — ' + text.slice(0, 120));

  const { referers, identity } = await fkMeta();
  const set = new Set(listed);
  const queue = [...listed];
  while (queue.length) {
    const t = queue.pop();
    for (const c of referers.get(t) ?? []) {
      if (!set.has(c)) {
        set.add(c);
        queue.push(c);
      }
    }
  }

  const remaining = new Set(set);
  const order = [];
  while (remaining.size) {
    let progressed = false;
    for (const t of [...remaining]) {
      const kids = referers.get(t);
      const blocked = kids && [...kids].some((c) => c !== t && remaining.has(c));
      if (!blocked) {
        order.push(t);
        remaining.delete(t);
        progressed = true;
      }
    }
    if (!progressed) {
      // FK cycle — should not happen in this schema; emit rest to surface it.
      order.push(...remaining);
      remaining.clear();
    }
  }

  const stmts = order.map((t) => `DELETE FROM [${t}]`);
  for (const t of order) {
    if (identity.has(t)) stmts.push(`DBCC CHECKIDENT ('${t}', RESEED, 0)`);
  }
  await pool.query(stmts.join(';\n'));
  return { rows: [], rowCount: 0 };
}

class MssqlTestClient {
  constructor() {
    this._pool = lazyPool();
  }

  async connect() {
    await this._pool.query('SELECT 1 AS ok');
  }

  async end() {
    await this._pool.end();
    sharedPool = null;
  }

  // PG schema.sql load = drop-all + recreate + seed (fresh, empty tables).
  // MSSQL equivalent: ensure guarded batches, then same wipe+seeds as a file
  // start (truncateAll re-seeds pricing_rules + platform_settings.commission).
  async rawSchema() {
    await ensureMssqlSchema();
    await truncateAll(this);
    return { rows: [], rowCount: 0 };
  }

  async query(text, params) {
    if (typeof text === 'string') {
      if (/^\s*TRUNCATE\b/i.test(text)) return truncateViaDelete(text, this._pool);
      if (PG_SCHEMA_BLOB.test(text)) return this.rawSchema();
    }
    return this._pool.query(text, params);
  }
}

// ------------------------------------------------------------- both modes
// Catalog introspection — same assertions on both engines (pg_catalog vs sys).
export async function tableExists(client, table) {
  const r = await client.query(
    'SELECT table_name FROM information_schema.tables WHERE table_name = $1',
    [table],
  );
  return r.rowCount > 0;
}

export async function indexExists(client, name) {
  const q =
    testDbMode === 'mssql'
      ? 'SELECT name FROM sys.indexes WHERE name = $1'
      : 'SELECT indexname FROM pg_indexes WHERE indexname = $1';
  const r = await client.query(q, [name]);
  return r.rowCount > 0;
}

// CHECK-constraint definitions on a table (pg_get_constraintdef vs
// sys.check_constraints.definition).
export async function checkConstraintDefs(client, table) {
  const q =
    testDbMode === 'mssql'
      ? `SELECT definition AS def FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID($1)`
      : `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         WHERE t.relname = $1 AND c.contype = 'c'`;
  const r = await client.query(q, [table]);
  return r.rows.map((x) => x.def);
}

export async function applyTestSchema(client, root) {
  if (typeof client.rawSchema === 'function') {
    await client.rawSchema();
    return;
  }
  // Fresh schema per file: suites share one test DB sequentially, so wipe
  // all public tables first (extension/functions survive; triggers drop with
  // their tables). Without this, a previous file's schema makes
  // non-idempotent migration statements (e.g. 014 ADD CONSTRAINT) fail with
  // "already exists". Test-only helper — production migrate untouched.
  await client.query(
    `DO $$ DECLARE r RECORD; BEGIN
       FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
         EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE';
       END LOOP;
     END $$;`,
  );
  await client.query(await readFile(path.join(root, 'db', 'schema.sql'), 'utf8'));
  let migs = [];
  try {
    migs = (await readdir(path.join(root, 'db', 'migrations')))
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch {
    // Skip if migrations folder is missing.
  }
  for (const f of migs) {
    await client.query(await readFile(path.join(root, 'db', 'migrations', f), 'utf8'));
  }
  await client.query(await readFile(path.join(root, 'db', 'seed.sql'), 'utf8'));
}

// Raw TRUNCATEs used directly by test files must drain in-flight monitor
// writes first AND survive the residual race: TRUNCATE ... admins ...
// CASCADE also cascades to error_catalog/system_alerts (their FKs reference
// admins), so a concurrent monitor INSERT INTO error_catalog deadlocks with
// it (PG 40P01 / MSSQL 1205). The competing write commits in milliseconds —
// drain again and retry.
export async function truncateRaw(client, sql) {
  for (let attempt = 1; ; attempt += 1) {
    await monitoringIdle();
    try {
      return await client.query(sql);
    } catch (err) {
      const code = String(err?.code ?? '');
      const dead =
        code === '40P01' ||
        code === '1205' ||
        Number(err?.number) === 1205 ||
        /deadlock/i.test(String(err?.message ?? ''));
      if (!dead || attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

export async function truncateAll(client) {
  // Background monitoring writes (activity/error/alert) from the previous
  // test must land BEFORE the wipe, or they leak into the next test.
  await monitoringIdle();
  // Clear all transactional tables + restore pricing seed (else ratesFor returns 400 unknown_vehicle).
  // pricing_rules is TRUNCATEd (so pricing PUT mutations do not leak), then seed re-inserted.
  // In mssql mode the TRUNCATE is emulated by the client (FK-ordered DELETEs).
  const want = [
    'users', 'drivers', 'admins', 'bookings', 'ratings', 'pricing_rules',
    'audit_logs', 'pricing_history', 'idempotency_keys', 'enterprise_inquiries',
    'driver_locations', 'payments', 'payment_adjustments', 'settlements',
    'settlement_period_items', 'settlement_periods', 'password_reset_otps',
    'password_reset_tokens', 'account_security_questions',
    'driver_declines', 'wa_conversations', 'notifications', 'device_tokens',
    'announcements', 'announcement_push_log',
    'app_releases', 'app_release_push_log',
    // Control-center tables (db/mssql/009-013 + db/migrations/031) —
    // existence filter keeps this list safe on any schema vintage.
    'admin_settings_history', 'admin_settings',
    'driver_commission_profiles', 'commission_rules',
    'payout_transactions', 'settlement_approvals',
    'reconciliation_items', 'payment_reconciliation',
    'admin_role_members', 'admin_permissions', 'admin_roles',
    'admin_audit_logs', 'notification_templates',
    // Monitoring dashboard (db/mssql/016, db/migrations/029).
    'error_catalog', 'activity_logs', 'system_alerts',
    // Phase 2 rides (db/mssql/018).
    'ride_offers', 'rides', 'driver_presence',
  ];
  // CI runs vitest against PG where db/mssql/005 was never applied — only
  // TRUNCATE tables that actually exist on this engine (both support
  // information_schema.tables).
  const existRes = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE'",
  );
  const exist = new Set(existRes.rows.map((r) => r.table_name));
  const list = want.filter((t) => exist.has(t));
  await truncateRaw(client, `TRUNCATE ${list.join(', ')} RESTART IDENTITY CASCADE`);
  await client.query(
    `INSERT INTO pricing_rules
       (vehicle_type, base_rs, per_km_rs, helper_rs, minimum_fare,
        size_small_extra, size_big_extra,
        weight_0_100, weight_100_300, weight_300_500, weight_500_plus) VALUES
       ('Pickup', 250, 17.5, 200, 250, 0, 0, 0, 0, 0, 0),
       ('Mini Truck', 450, 22.5, 200, 450, 0, 0, 0, 0, 0, 0),
       ('Mini Tractor', 750, 30, 200, 750, 0, 0, 0, 0, 0, 0)`,
  );
  // Config reseed: TRUNCATE ... CASCADE follows FKs and wipes platform_settings
  // (updated_by -> admins). Every suite needs the default commission present.
  await client.query(
    `INSERT INTO platform_settings (key, value) VALUES ('commission', '{"pct": 15.00}')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
}

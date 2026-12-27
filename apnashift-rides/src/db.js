// Shared DB — same MSSQL instance/schema as apnashift-backend.
// Reuses the backend pool factory so SQL translation + pg-parity stay identical.
// Env (MSSQL_*) is loaded by ./config.js before this module is imported.
import { createMssqlPool } from '../../apnashift-backend/src/mssql/db.js';

const pool = createMssqlPool();

export function query(text, params) {
  return pool.query(text, params);
}

export { pool };

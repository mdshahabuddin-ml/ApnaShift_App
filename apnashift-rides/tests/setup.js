// Runs BEFORE each test file's imports (env must be set before config loads).
process.env.NODE_ENV ??= 'test';
process.env.JWT_SECRET ??= 'test-only-secret-please-change-in-prod-1234567890';
process.env.JWT_EXPIRES_IN ??= '7d';
process.env.RATE_LIMIT_MAX ??= '10000';
process.env.AUTH_RATE_LIMIT_MAX ??= '1000';
process.env.MATCH_RADIUS_KM ??= '50';
process.env.MATCH_MAX_OFFERS ??= '5';
process.env.MATCH_OFFER_TTL_MS ??= '90000';

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Load backend .env (MSSQL_*) AFTER ??= defaults.
require('dotenv').config({
  path: require('node:path').join(
    require('node:path').dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
    '..',
    'apnashift-backend',
    '.env',
  ),
});

if (process.env.MSSQL_USER) {
  process.env.DB_DRIVER = 'mssql';
  process.env.MSSQL_DATABASE = process.env.TEST_MSSQL_DATABASE ?? 'ApnaShiftDB_test';
}

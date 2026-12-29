import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // Test env (JWT secret, limiter off, test DB) — before test file imports.
    setupFiles: ['tests/setup.js'],
    // DB integration suites against a real engine: a trip-advance test now
    // does register+create+accept+3 status PATCHes+OTP fetch, which sits
    // well above vitest's 5s default on SQL Server. Timeouts abort a test
    // mid-flight and leave its transaction open for the next file's
    // TRUNCATE — hence a generous limit instead of the default.
    testTimeout: 30000,
    hookTimeout: 30000,
    // DB suites share one test DB (they TRUNCATE) —
    // parallel files would wipe each other's data. Run sequentially.
    // (vitest 4: poolOptions removed; singleFork -> fileParallelism.)
    pool: 'forks',
    fileParallelism: false,
  },
});

// Rides service config — loads backend .env first (shared JWT + MSSQL),
// then local .env overrides (RIDES_PORT, match tuning).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
// apnashift-rides/src -> apnashift-backend/.env
dotenv.config({ path: path.join(here, '..', '..', 'apnashift-backend', '.env') });
dotenv.config();

function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: num('RIDES_PORT', 3001),
  jwtSecret: process.env.JWT_SECRET ?? '',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  rateLimitWindowMs: num('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  rateLimitMax: num('RATE_LIMIT_MAX', 300),
  trustProxy: process.env.TRUST_PROXY ?? '',
  matchRadiusKm: num('MATCH_RADIUS_KM', 5),
  matchMaxOffers: num('MATCH_MAX_OFFERS', 5),
  matchOfferTtlMs: num('MATCH_OFFER_TTL_MS', 90000),
  fareBaseRs: num('FARE_BASE_RS', 30),
  farePerKmRs: num('FARE_PER_KM_RS', 12),
  fareMinRs: num('FARE_MIN_RS', 50),
};

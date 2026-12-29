# ApnaShift backend — production image (Railway + CI use this).
# Build context = REPO ROOT:  docker build -f apnashift-backend/Dockerfile .
# (CI build job: apnashift-backend/ se `docker build -f Dockerfile ..`.)
# Context root isliye ki super-admin-module/ apnashift-backend/ ke BAHAR hai
# (repo root par) aur super-admin.html (public/) /api/superadmin maangta hai.
#
# IMAGE LAYOUT = REPO LAYOUT (Wave 3 M10): /app/apnashift-backend + /app/super-admin-module.
# Dono modules apne aapas me relative imports karte hain
# (src/app.js -> ../../super-admin-module; superAdminRoutes.js ->
# ../../apnashift-backend) — repo jaisa shape hone par wahi paths image me
# bhi resolve hote hain, koi code change nahi.
#
# No secrets are baked in: DATABASE_URL / JWT_SECRET always come from the
# runtime environment (Railway variables / CI secrets). Map/geocode/routing
# use the keyless OpenStreetMap stack (Nominatim + OSRM + CARTO).
# Frontend is served from ./public (already committed in the repo).
FROM node:22-slim AS deps
WORKDIR /app/apnashift-backend
COPY apnashift-backend/package.json apnashift-backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-slim AS runner
ENV NODE_ENV=production
WORKDIR /app/apnashift-backend
COPY --from=deps /app/apnashift-backend/node_modules ./node_modules
COPY apnashift-backend/package.json apnashift-backend/package-lock.json ./
COPY apnashift-backend/src ./src
COPY apnashift-backend/db ./db
COPY apnashift-backend/scripts ./scripts
COPY apnashift-backend/public ./public
COPY apnashift-backend/openapi.yaml ./
# Sibling of apnashift-backend (repo-root shape) — dono relative imports
# yahan exact waise resolve hote hain jaise full repo me.
COPY super-admin-module /app/super-admin-module
# Railway injects PORT; default 3000 for local docker runs.
ENV PORT=3000
EXPOSE 3000
# NOTE: migrations are NOT run at container boot (CI runs db:migrate
# explicitly before deploy — never auto-migrate inside a release command).
CMD ["node", "src/server.js"]

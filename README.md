# ApnaShift_APP

On-demand shifting (Pickup, Mini Truck, Mini Tractor) — one city MVP.

**Engine: Microsoft SQL Server only** (local `LAPTOP-0KTPRBS3\SQLEXPRESS01`;
AGENTS.md standing rule — koi naya PostgreSQL path nahi). Express app dual-engine
code rakhta hai (`DB_DRIVER=mssql|pg`) sirf legacy/CI parity ke liye.

## Module map (7 modules + docs)

| Dir | Kya hai |
|---|---|
| `apnashift-backend/` | Express API + `public/` (deployed frontend mirror) + `db/` (schema, migrations, `mssql/` batches) |
| `apnashift-frontend/` | Frontend source pages — `public/` ka **byte-identical mirror** (CI dono directions check karta hai) |
| `apnashift-waitlist/` | Standalone waitlist page + Apps Script `Code.gs` |
| `apnashift-rides/` | Phase-2 rides module — **FROZEN** (decision D1: integrate/archive baad me; CI me nahi, vulns known) |
| `apnashift_app/` | Flutter customer/driver app (D3: test expansion Wave 4 me planned) |
| `super-admin-module/` | Read-only Super Admin router (`backend/`) + UI (`frontend/`) — repo-root par, Docker image me bhi COPY hota hai; UI ki **3 copies byte-identical** honi chahiye (CI check) |
| `docs/` | Historical decision docs — banners dekho (MSSQL_CUTOVER, D1_HOST_OPTIONS superseded hain) |

> App-level API docs: `apnashift-backend/docs/API.md` + `apnashift-backend/openapi.yaml`.
> Ye README repo + **CI/CD pipeline** ke liye hai. Project audit/backlog:
> `06_PROJECT_REVIEW.md` (security-fix workspace, Dec 2026).

## CI/CD pipeline (`.github/workflows/ci-cd.yml`)

```
GitHub push/PR (main)
  -> lint (eslint + non-blocking npm audit)
  -> tests          (vitest vs real Postgres 15 service, parallel)
  -> tests-mssql    (vitest vs REAL SQL Server 2022 service — mandated engine)
  -> build (mirror check BOTH directions + super-admin 3-copy + docker build)
  -> [STAGING]  migrate -> railway up -> /health + /ready -> smoke FULL
  -> [PROD]     migrate -> railway up -> /health + /ready -> smoke HEALTH-ONLY
  -> fail? -> rollback instructions (manual redeploy, DB touch nahi)
```

**Deploy reality (Dec 2026):** Railway wind-down deadline (≈Oct 31 2026) paar
ho chuka — repo variable `DEPLOY_DISABLED=true` hai, isliye deploy/verify/smoke
jobs **skip** hote hain; lint/tests/build aage badhte hain. Railway services
wapis lana ho to variable `false` karo (dashboard → Settings → Actions →
Variables) — pehle Railway config (root directory + Dockerfile path) verify karo.

Har job fail hone par `::error::CI FAIL/SMOKE FAIL/DEPLOY RUKA...` message aata hai —
log me seedha pata chalta hai kaunsa gate toota aur local me kaise reproduce karein.

| Job | Kya karta hai | Fail par |
|---|---|---|
| `lint` | `npm run lint` + non-blocking `npm audit --omit=dev --audit-level=high` | Push aage nahi badhta |
| `test` | Test DB migrate (PG) + `vitest run` (`tests/mssql.test.js` excluded — uska engine job hai) | Push aage nahi badhta |
| `test-mssql` | SQL Server 2022 service → `db:migrate:mssql` → **poori vitest suite** (mssql tests included) | Push aage nahi badhta (required-check promotion stable hone par) |
| `flutter-test` | `flutter pub get` + `flutter analyze` + `flutter test` (Flutter 3.47.1, `apnashift_app/` — Wave 4 D3) | Push aage nahi badhta (abhi non-required; promote baad me) |
| `build` | Mirror sync check (frontend↔public dono directions + super-admin 3-copy) + `docker build` (context = repo root) | Push aage nahi badhta |
| `deploy-staging` | Staging DB migrate (additive) + `railway up` (staging env) — *abhi skip* | Prod ko haath nahi lagta |
| `verify-staging` | 5 min tak `/api/health` + `/api/ready` (`"db":"up"`) — *abhi skip* | Prod deploy NAHI hota |
| `smoke-staging` | Admin banakar **FULL E2E** — *abhi skip* | Prod deploy NAHI hota |
| `deploy-production` | Sirf `main` + staging-green ke baad — *abhi skip* | — |
| `verify-production` | `/health` + `/ready` + smoke **HEALTH-ONLY** — *abhi skip* | Rollback instructions |
| `rollback-note` | `failure()` par manual rollback steps print karta hai | — |

Required checks (ruleset): `CI FAIL? -> lint`, `CI FAIL? -> tests`,
`CI FAIL? -> build` + gitleaks secret scan. Merge `main` par PR se hi hota hai.

**Tests map (requirement coverage):** health+ready `tests/health.test.js`,
auth `tests/auth.test.js`, booking `tests/bookings.test.js`,
driver assignment `tests/booking-dispatch.test.js`,
location posts `tests/tracking.test.js`, live tracking `tests/booking-tracking.test.js`,
enterprise `tests/enterprise.test.js`, security reset+lockout
`tests/security-reset.test.js`, RBAC `tests/rbac*.test.js`,
regression journeys `regression/` (19 tests), DB connectivity `/api/ready` +
`tests/audit*.test.js`. `tests/mssql.test.js` ka live part **`tests-mssql` job**
me real SQL Server par chalta hai (Wave 2 H6).

## Security posture (Dec 2026)

- Dependency remediation (PR #7), gitleaks secret-scan CI (PR #8),
  security code fixes H1–H3/M1/M4–M6 (PR #9), CI-truth H4–H6/M15/M16 +
  hygiene (PR #10, Wave 3).
- Push protection + secret scanning GitHub par ON; ruleset `main` par required
  checks ke bina merge nahi hota; workflow token `permissions: contents: read`.
- Production deploy disabled (`DEPLOY_DISABLED=true`) — koi Railway/DB
  production change CI se kabhi nahi hota.
- Migrations additive-only (`IF NOT EXISTS` / `ADD COLUMN IF EXISTS`) — kabhi
  DROP/TRUNCATE/DELETE nahi.

## GitHub Secrets (repo Settings -> Secrets and variables -> Actions)

| Secret | Kaunsa |
|---|---|
| `RAILWAY_TOKEN` | Railway CLI token — **production**-scoped (sirf production migrate/deploy jobs) |
| `RAILWAY_TOKEN_STAGING` | Railway CLI token — **staging**-scoped (staging migrate/deploy/smoke jobs). Railway Project → Tokens se banao, Environment = staging |
| `RAILWAY_PROJECT_ID` | Railway project id |
| `RAILWAY_STAGING_SERVICE_ID` | Staging backend service id |
| `RAILWAY_PRODUCTION_SERVICE_ID` | Production backend service id |
| `STAGING_DATABASE_URL` | Staging Postgres host:port (sirf migrate + admin:create steps) |
| `PRODUCTION_DATABASE_URL` | **Legacy — ab CI use nahi karta** |
| `STAGING_BASE_URL` | `https://<staging>.up.railway.app` (trailing slash nahi) |
| `PRODUCTION_BASE_URL` | `https://apnashiftapp-production.up.railway.app` |

Koi secret kabhi code/`.env`/image me commit nahi hota (root + module
`.gitignore` `.env*` cover karta hai, `.env.example` tracked hai; Dockerfile me
`ENV` se koi secret set nahi hota).

## Railway variables (dashboard -> service -> Variables)

Staging aur production me **alag-alag values**: `DATABASE_URL` (postgres plugin),
`JWT_SECRET` (lambe random, dono env me different), `JWT_EXPIRES_IN=7d`,
`NODE_ENV=production`, `TRUST_PROXY=1`, `BCRYPT_ROUNDS=12`.
Maps/geocode/routing keyless OpenStreetMap stack hai (Nominatim + OSRM +
CARTO) — `GEOAPIFY_API_KEY` retired. `WHATSAPP_*` abhi khaali (mock/none
default). `DATABASE_URL` kabhi GitHub Secret se app me inject nahi hota —
Railway plugin khud deta hai.

## Pipeline kaise trigger hoti hai

- **`main` par push** -> full pipeline: CI -> staging -> production (sab green par;
  abhi deploy jobs skip).
- **Pull request** -> sirf lint/test/test-mssql/build (deploy jobs skip; required
  checks green bina merge nahi hota).
- **Manual** (Actions -> CI/CD -> Run workflow): `staging` ya `production` —
  `DEPLOY_DISABLED=true` rehne tak dono sirf CI tak chalte hain.

## Staging kaise kaam karta hai

1. `DATABASE_URL=<staging> npm run db:migrate` — saari migrations additive hain
   (`IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`); **koi DROP/TRUNCATE/DELETE
   CI se kabhi nahi chalta.**
2. `railway up --service <staging-id> --environment staging`.
3. `/api/health` (200 + `ok:true`) aur `/api/ready` (200 + `db:"up"`) 5 min retry.
4. Unique phone/password wala admin banakar `scripts/smoke.js` FULL mode:
   register -> admin-verify -> booking -> accept -> GPS posts ->
   tracking `live` + latest marker + last_updated -> enterprise inquiry.
   Staging par banta test data disposable hai (staging DB kabhi prod se nahi judta).

## Production deploy kaise hota hai

Sirf jab: branch `main` **aur** staging ke saare gates green. Phir:
prod migrate -> `railway up` (production env) -> `/health` + `/ready` ->
smoke **HEALTH-ONLY** (sirf read checks — production me koi user/booking/test
data NAHI banta). Full E2E prod par automatic kabhi nahi chalta.

## Rollback kaise hota hai

Automatic DB rollback **nahi** hai (by design — migrations additive hain, purana
code naye columns ko ignore karta hai, isliye down-migration ki zaroorat nahi).

1. Railway dashboard -> service -> **Deployments** -> pichla GREEN deployment ->
   **Redeploy** (staging ya production, jo toota ho).
2. Logs me `SMOKE FAIL <gate>` / `DEPLOY RUKA` line dekho — kaaran likha hota hai.
3. Fix karke `main` par push karo — pipeline phir staging se shuru hogi.

## Local verify (CI jaisa)

```powershell
cd apnashift-backend
npm ci
npm run lint
npx vitest run              # .env ke MSSQL_* creds se full suite (~492 tests)
# Docker image (context = REPO ROOT — Wave 3 M10):
cd ..
docker build -f apnashift-backend/Dockerfile -t apnashift-backend:ci .
# Smoke health-mode (localhost server ke khilaaf, koi test data nahi):
cd apnashift-backend; node src/server.js      # PORT=3000, .env se
# nayi shell:
$env:SMOKE_BASE_URL='http://localhost:3000'; $env:SMOKE_MODE='health'; node scripts/smoke.js
```

## Super Admin panel

- UI: `/super-admin.html` (Express `public/` se serve hota hai) — teen copies
  byte-identical: `super-admin-module/frontend/` + `apnashift-frontend/` +
  `apnashift-backend/public/` (CI `cmp` check).
- API: `/api/superadmin/*` — `src/app.js` dynamic import se mount hota hai;
  Docker image me module `/super-admin-module/` par COPY hota hai (M10).
- Pehla super_admin: `node super-admin-module/scripts/promote-super-admin.js <phone>`.
- API base URL pages me `api-config.js` se aata hai (localhost→:3000, baaki
  same-origin) — koi page production URL hardcode nahi karta (M12).

## Notifications (bell + history) + live tracking

- **Bell**: homepage header me 🔔 — logged-in customer/driver ko unread count,
  recent 8, mark-all-read, `notifications.html` link. Logged-out ko login prompt.
- **Emit points** (sab best-effort — booking/driver flows kabhi nahi rukte):
  create → `booking_created` (customer); accept/admin-assign → `booking_accepted`
  (customer) + `assignment_received` (driver); arrived → `driver_arrived`;
  in_transit → `trip_started`; delivered → `trip_completed`; user-cancel →
  `booking_cancelled` (assigned driver). Dedupe: `UNIQUE(booking, recipient, type)`.
- **Live**: `GET /api/notifications/stream?since=` (SSE + heartbeat, fetch-based
  taaki Bearer header jaye) + 30s poll fallback + auto-reconnect. GPS tracking
  purana wala hi hai (`tracking.html`, SSE + 10s poll, `driver_locations` 30d).
- **Track buttons**: customer-dashboard + my-bookings + booking-detail me
  `accepted/arrived/in_transit` + assigned driver par hi "Track live".
- **Retention**: `NOTIF_RETENTION_DAYS` (default 90) — sirf READ rows prune hote
  hain (`npm run notifications:prune`); unread kabhi nahi.
- **Push (Phase 2)**: `FCM_PROJECT_ID` + `FCM_CLIENT_EMAIL` + `FCM_PRIVATE_KEY`
  (Railway Variables, multiline `\n` supported) set hon par device-token
  registration (`POST /api/notifications/device-tokens`) ke baad push ON;
  nahi to in-app row hi source of truth. **E2E push test credentials milne
  tak pending hai — tracking operational declare nahi kiya gaya.**
- ETA: OSRM `/route` proxy se (keyless) real routing par hi; warna tracking
  page ka purana "no ETA, real location only" copy rehta hai. Koi simulated GPS nahi.

## Baaki manual steps (abhi automation ke bahar)

1. Upar wale GitHub Secrets + Railway variables (staging/prod alag) set karna
   (Railway wapis chalane par).
2. Railway me `staging` + `production` environments + dono services banana,
   IDs secrets me daalna; **Dockerfile path/context bhi verify karna** (ab
   context = repo root, Dockerfile = `apnashift-backend/Dockerfile`).
3. Deploy re-enable: repo variable `DEPLOY_DISABLED=false` + pehla run
   Actions tab me green dekhna.
4. Docker daemon is machine par available hai — `docker build` locally bhi
   chal raha hai (upar command).

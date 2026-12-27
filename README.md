# ApnaShift_APP

On-demand shifting (Pickup, Mini Truck, Mini Tractor) — one city MVP.
`apnashift-backend/` (Express + Postgres, frontend ko `public/` se serve karta hai),
`apnashift-frontend/` (source pages), `apnashift-waitlist/` (alag static page).

> App-level API docs: `apnashift-backend/docs/API.md` + `apnashift-backend/openapi.yaml`.
> Ye README repo + **CI/CD pipeline** ke liye hai.

## CI/CD pipeline (`.github/workflows/ci-cd.yml`)

```
GitHub push (main)
  -> lint (npm run lint)
  -> tests (vitest, real Postgres 15 service)
  -> build (public/ mirror check + docker build)
  -> [STAGING]  migrate -> railway up -> /health + /ready -> smoke FULL
  -> [PROD]     migrate -> railway up -> /health + /ready -> smoke HEALTH-ONLY
  -> fail? -> rollback instructions (manual redeploy, DB touch nahi)
```

Har job fail hone par `::error::CI FAIL/SMOKE FAIL/DEPLOY RUKA...` message aata hai —
log me seedha pata chalta hai kaunsa gate toota aur local me kaise reproduce karein.

| Job | Kya karta hai | Fail par |
|---|---|---|
| `lint` | `npm run lint` | Push aage nahi badhta |
| `test` | Test DB migrate + `vitest run` (mssql excluded — neeche note) | Push aage nahi badhta |
| `build` | `public/` mirror sync check + `docker build` | Push aage nahi badhta |
| `deploy-staging` | Staging DB migrate (additive) + `railway up` (staging env) | Prod ko haath nahi lagta |
| `verify-staging` | 5 min tak `/api/health` + `/api/ready` (`"db":"up"`) | Prod deploy NAHI hota |
| `smoke-staging` | Admin banakar **FULL E2E** (neeche) | Prod deploy NAHI hota |
| `deploy-production` | Sirf `main` + staging-green ke baad; prod migrate + `railway up` | — |
| `verify-production` | `/health` + `/ready` + smoke **HEALTH-ONLY** (koi test data nahi) | Rollback instructions |
| `rollback-note` | `failure()` par manual rollback steps print karta hai | — |

**Tests map (requirement coverage):** health+ready `tests/health.test.js`,
auth `tests/auth.test.js`, booking `tests/bookings.test.js`,
driver assignment `tests/booking-dispatch.test.js`,
location posts `tests/tracking.test.js`, live tracking `tests/booking-tracking.test.js`,
enterprise `tests/enterprise.test.js`, DB connectivity `/api/ready` + `tests/audit*.test.js`.
`tests/mssql.test.js` CI me excluded hai — usko real SQL Server chahiye jo
GitHub runners par nahi hota (known env gap, app code se unrelated).

## GitHub Secrets (repo Settings -> Secrets and variables -> Actions)

| Secret | Kaunsa |
|---|---|
| `RAILWAY_TOKEN` | Railway CLI token — **production**-scoped (sirf production migrate/deploy jobs) |
| `RAILWAY_TOKEN_STAGING` | Railway CLI token — **staging**-scoped (staging migrate/deploy/smoke jobs). Railway Project → Tokens se banao, Environment = staging |
| `RAILWAY_PROJECT_ID` | Railway project id |
| `RAILWAY_STAGING_SERVICE_ID` | Staging backend service id |
| `RAILWAY_PRODUCTION_SERVICE_ID` | Production backend service id |
| `STAGING_DATABASE_URL` | **Legacy — ab CI use nahi karta**: migrate/create-admin ab `railway run` se Railway Postgres service sehi URL lete hain |
| `PRODUCTION_DATABASE_URL` | **Legacy — ab CI use nahi karta**: same, `railway run` se |
| `STAGING_BASE_URL` | `https://<staging>.up.railway.app` (trailing slash nahi) |
| `PRODUCTION_BASE_URL` | `https://apnashiftapp-production.up.railway.app` |

Koi secret kabhi code/`.env`/image me commit nahi hota (`.env` gitignored hai —
`git ls-files | grep '\.env$'` khaali aana chahiye; Dockerfile me `ENV` se koi
secret set nahi hota).

## Railway variables (dashboard -> service -> Variables)

Staging aur production me **alag-alag values**: `DATABASE_URL` (postgres plugin),
`JWT_SECRET` (lambe random, dono env me different), `JWT_EXPIRES_IN=7d`,
`NODE_ENV=production`, `TRUST_PROXY=1`, `BCRYPT_ROUNDS=12`.
Maps/geocode/routing keyless OpenStreetMap stack hai (Nominatim + OSRM +
CARTO) — `GEOAPIFY_API_KEY` retired, Railway me se bhi hata do.
`WHATSAPP_*` abhi khaali (mock/none default). `DATABASE_URL` kabhi GitHub
Secret se app me inject nahi hota — Railway plugin khud deta hai; Secrets wale
URLs sirf CI ke migrate/admin steps use karte hain.

## Pipeline kaise trigger hoti hai

- **`main` par push** -> full pipeline: CI -> staging -> production (sab green par).
- **Pull request** -> sirf lint/test/build (deploy jobs skip; tootne par merge mat karo).
- **Manual** (Actions -> CI/CD -> Run workflow): `staging` (CI + staging tak) ya
  `production` (CI + staging-green + production). Production manual bhi gates
  skip nahi karta.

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
npm run lint
$env:TEST_DATABASE_URL='postgres://apnashift:changeme@localhost:5433/apnashift_test'
npx vitest run tests/health.test.js   # + /ready test
# Smoke health-mode (localhost server ke khilaaf, koi test data nahi):
$env:SMOKE_BASE_URL='http://localhost:3000'; $env:SMOKE_MODE='health'; node scripts/smoke.js
```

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

1. Upar wale 8 GitHub Secrets + Railway variables (staging/prod alag) set karna.
2. Railway me `staging` + `production` environments + dono services banana,
   IDs secrets me daalna. (Maujooda production service ko chheda nahi gaya.)
3. Pehli baar workflow `main` par push karke Actions tab me green dekhna —
   **real Railway deploy abhi verify nahi hua** (tokens/IDs milne ke baad hoga).
4. `docker build` local/Docker-Desktop par verify karna (is machine par Docker
   daemon available nahi tha — CI `build` job ise pakdega).

# ApnaShift — Full Project Audit (Start → Current State)

**Repo:** `E:\ApnaShift_APP` · **Branch:** `main` · **HEAD:** `4c85f2c "Apnashif"`  
**Audit date:** 2026-10-24 · **Mode:** READ-ONLY (no files/databases modified; run against local `LAPTOP-0KTPRBS3\SQLEXPRESS01` test DB `ApnaShiftDB_test` only)

---

## Executive Summary

| Area | Verdict | Notes |
|---|---|---|
| Backend architecture | ✅ Strong | Clean layered design, Zod validation everywhere, dual-DB driver, additive-only migrations |
| Security | ✅ Mostly strong | No tracked `.env`, JWT min-32 check, parameterized SQL, rate limits; 2 hygiene issues (backup w/ PII in git, 563 build artifacts committed) |
| DB (MSSQL canonical) | ✅ Good | Consolidated MSSQL schema covers all 25 tables; PG has 25 migrations; translator + dual-mode tests exist |
| Backend lint | ❌ **2 errors** | `deliveryOtp.js` unused import; `fcm.js` unused var → CI `lint` gate fails |
| Backend tests | ❌ **49/326 failing** | Latest commit (`4c85f2c`) added delivery-OTP enforcement but only updated ~4 test files; 14 files break → CI `test` gate fails |
| Frontend mirror sync | ❌ **drift** | `terms.html` differs FE vs `public/` → CI `build` gate would fail |
| Web frontend OTP UX | ❌ **gap** | Driver side prompts for OTP; **customer side never displays `delivery_otp`** (Flutter app does) |
| Flutter app | ✅ Good | 37/37 tests pass; analyze = 1 info-level issue (`driver_home.dart:481`) |
| CI/CD pipeline | ⚠️ Well-designed but currently red | Gates would stop deploy today; Railway wind-down ≈ Oct 31 2026 (7 days) with host decision pending (`docs/D1_HOST_OPTIONS.md`) |
| Docs | ⚠️ Partial | README solid; `openapi.yaml` stale; super-admin module header comment outdated |

**Bottom line:** The codebase is mature and thoughtfully engineered, but HEAD is **not shippable**: lint + tests + mirror-sync CI gates would all fail. The delivery-OTP feature shipped in the last commit without updating the test suite, the web customer UI, or `openapi.yaml`.

---

## 1. Repository Layout

| Path | Purpose |
|---|---|
| `apnashift-backend/` | Node 20 / Express (ESM) API; serves `public/` static frontend |
| `apnashift-frontend/` | Web UI source (35 HTML/JS files); **must mirror** into `apnashift-backend/public/` (CI-enforced) |
| `apnashift_app/` | Flutter app (Android/iOS/Web/Windows/Desktop) — customer, driver, admin, super-admin flows |
| `super-admin-module/` | Read-only SELECT router, dynamically imported; intentionally excluded from Docker image |
| `apnashift-waitlist/` | Static waitlist page + Google Apps Script backend |
| `docs/` | Settlement audit, MSSQL cutover runbook, host-options decision doc |
| `backups/` | PG dumps (`.dump*` gitignored; **one `.sql` backup is tracked — see §6**) |
| `.github/workflows/ci-cd.yml` | lint → test → build → staging (migrate, deploy, health, full smoke) → prod (health-only) |

**Working tree:** 2 uncommitted changes — `apnashift_app/pubspec.yaml` (`firebase_core` `^3.8.0` → `^3.15.2`) and an Android build report HTML. Flutter tests pass against the bumped constraint.

---

## 2. Backend Core (app / config / db / middleware)

### Strengths
- **`server.js`**: refuses to start without `JWT_SECRET` (≥ 32 chars); logs no secrets; graceful shutdown with 10s timeout; tickers for announcements/app-updates.
- **`app.js`**: Helmet with deliberate CSP relaxation (inline scripts/styles required by the static pages) + `connect-src` allowing self/https/localhost; CORS from env; raw-body capture for WhatsApp HMAC; per-route rate-limit tiers (global / auth / write / estimate / track / notify); central error handler (Zod details field+message only, no values; stacks only in dev-500).
- **`config.js`**: every knob env-driven; both engines configurable; non-test warnings for missing `DATABASE_URL`/`JWT_SECRET`.
- **`db.js`**: one entry point; `mssql` when `DB_DRIVER=mssql` or MSSQL creds present, else `pg`. MSSQL pool emulates pg-style `$n` params and `{rows,rowCount}`.
- **Middleware**: `requireAuth` (Bearer-only, payload shape-checked), `requireRole` (`super_admin` passes every admin gate — single point), `requireVerifiedDriver` (verified + active), app-update gate, maintenance gate (from announcements service).
- **Utils**: UUID param → 404 (no info leak); Indian phone normalization; timing-safe OTP compare in delivery OTP.

### Lint failures (CI-blocking)
1. `src/services/deliveryOtp.js:14` — `query` imported from `../db.js` but **never used** (functions take pooled `q` param).
2. `src/services/fcm.js:128` — `const res = await app.messaging().sendEachForMulticast(...)` — `res` never read (results taken from `batch.responses`).

Both are trivial fixes (`remove import` / `await app.messaging().sendEachForMulticast(...)` without binding).

---

## 3. Database (MSSQL canonical, PG parity)

- **PG**: `db/schema.sql` (canonical, 25 tables) + migrations `002`–`026`, all additive (`IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`).
- **MSSQL**: consolidated `db/mssql/001_schema.sql` (25 `CREATE TABLE`s incl. payments, settlements, notifications, device_tokens, driver_declines, password_reset_otps, wa_conversations, pricing v2 columns, commission/dispute columns, upi_id, application_ref) + incremental `002`–`008` (seed, tracking heading, unique-nullable fixes, announcements, triggers, app releases, delivery OTP). **Parity verified.**
- **Translator** (`src/mssql/translate.js`, ~40 KB) + `translate.test.js` passing. Test harness (`tests/helpers/db.js`) runs either engine; MSSQL wins over stray `TEST_DATABASE_URL`.
- **Money**: integer-paise math (`services/money.js`); `payments_split_ck` invariant; adjustments append-only; over-settlement blocked in code.
- **Delivery OTP (026 / MSSQL 008)**: secret + HMAC-derived 6-digit code, 5-attempt lock, 8h TTL, legacy NULL-secret trips exempt.
- **CI note**: GitHub `test` job uses Postgres 15 service and **excludes** `tests/mssql.test.js` (no SQL Server on runners — documented known gap).

---

## 4. API / Services / Validation

- **15 routers** under `/api` (health, auth, drivers register/public, admin, bookings, driver booking ops, settlements ×2, geo proxy, whatsapp webhook, mssql verification, notifications, announcements, app-updates, superadmin dynamic).
- **Zod validation** on every input; consistent `validation_failed` + field/message details.
- **Money/commission**: booking-time commission snapshot; due-limit blocks driver self-accept (admin assign unaffected); COD stays `pending` until settlement confirm.
- **Live tracking**: throttled GPS posts, SSE hub + poll fallback, admin active view, 30-day retention.
- **Notifications**: in-app bell + SSE + optional FCM push; dedupe `UNIQUE(booking, recipient, type)`; read-only retention prune.
- **WhatsApp**: webhook with HMAC verification; trip milestones only for `booking_source='WHATSAPP'`; best-effort (never blocks flows).
- **Pricing v2**: size tier / weight / item count / bulky → server-computed price; client price never trusted.

### ⚠️ Feature landed incomplete (HEAD commit `4c85f2c`)
Delivery OTP is enforced on `PATCH /api/driver/bookings/:id/status` for `delivered`, but:
- **Web customer UI missing**: `apnashift-frontend/booking-detail.html` and `tracking.html` never render `booking.delivery_otp` (Flutter `booking_detail_screen.dart` + `tracking_screen.dart` do). API returns it — web customers cannot read the code → **web-only deliveries are stuck** unless driver skips via legacy NULL path (which new bookings won't have).
- **openapi.yaml stale**: no `delivery_otp`, announcements, app-updates, decline, tracking, maintenance endpoints (1208 lines, predates several features).
- **superAdminRoutes.js header** still says "NEW FILE, NOT MOUNTED" though `app.js` mounts it dynamically — comment drift.

---

## 5. Web Frontend (`apnashift-frontend/` → `public/`)

- **Mirror drift (CI-blocking)**: `terms.html` line 273 `PAGE_I18N.meta_desc` differs between FE source and `public/` copy (wording only, 1 line).
- **Orphans in `public/`**: `admin.html` (intentional per `app.js` comment — owner page) and `driver.html` (legacy; no FE source — confirm still needed).
- Pages: full admin suite, driver suite, customer booking flow, tracking, notifications, help/legal, enterprise, super-admin. Vanilla JS + inline scripts (CSP-aligned), i18n, theme, callback popup.
- Driver dashboard correctly prompts for the 6-digit OTP on `delivered`; customer pages do not show it (§4).

---

## 6. Security Scan

| Check | Result |
|---|---|
| Tracked `.env` files | ✅ only `.env.example` (no secrets committed) |
| `.env.example` vs `.env` | ✅ example is a complete superset; no `.env`-only keys |
| Keystore / `key.properties` / p12 | ✅ not tracked (release signing stays gitignored) |
| `google-services.json` | ⚠️ tracked — normal for Firebase (public identifiers by design); acceptable |
| Parameterized queries | ✅ throughout; no string-built SQL found in routes/services |
| Secrets in logs | ✅ no `DATABASE_URL`/JWT/password logging found |
| **PII backup in git** | ❌ `backups/apnashift-main-20261014-1029.sql` (0.1 MB) is **tracked**: 11 users + 14 drivers + 6 admins (names, phones, bcrypt hashes), 478 wa_conversations rows, 16 bookings. Root `.gitignore` ignores `*.dump*` but **not `*.sql`**. Data stays in history even if file removed later. |
| **Repo junk tracked** | ❌ `apnashift_app/android/app/build/**` + `android/build/**` = **563 build-artifact files (~54% of 1,039 tracked files)**; also `apnashift-backend/x.tablename+` (empty), `test_routes.js` (13-line debug script), `apk-build-error.log` untracked but sitting in tree |
| `.gitignore` gaps | ❌ root ignores only backups dumps; `apnashift_app/.gitignore` has `/build/` but not `android/**/build/` |

---

## 7. CI/CD (`.github/workflows/ci-cd.yml`)

- **Flow:** push/PR → lint → tests (PG service, mssql excluded) → build (mirror cmp + docker) → staging migrate/railway-up/health/full-smoke → production migrate/up/health/health-only-smoke → rollback-note on failure. Concurrency group cancels stale runs. `DEPLOY_DISABLED` Actions variable gates Railway jobs (wind-down safety).
- **Current status vs gates:**
  1. **lint gate: FAIL** (2 unused-var errors, §2).
  2. **test gate: FAIL** (49 failures — see §8).
  3. **build gate: FAIL** (`terms.html` mirror drift, §5).
- Production smoke is read-only (health) — good; staging full smoke stops at accept+GPS so it is **not** OTP-affected.
- Minor inconsistency: production migrate uses `--service ApnaShift_App` while staging uses `--service Postgres`.
- **Operational clock:** Railway winds down ≈ **Oct 31 2026** (`docs/D1_HOST_OPTIONS.md`, D1 gate): host decision (Railway Hobby $5 PG / Azure SQL MSSQL ~$10 / Oracle free / VPS+Express) still pending.

---

## 8. Tests — Detailed Failure Analysis

**Command:** `npx vitest run --exclude tests/mssql.test.js` (MSSQL mode, `ApnaShiftDB_test`)  
**Result:** 24/38 files pass, **277/326 tests pass, 49 fail** (≈229 s).

| Category | Count | Cause |
|---|---|---|
| Delivery OTP required (expected 200, got 400) | **45** | Older suites advance to `delivered` without `otp`; commit `4c85f2c` only updated `delivery-otp`, `booking-tracking`, `bookings`, `whatsapp` tests |
| `payment_method:'online'` → `validation_failed` vs expected `unsupported_payment_method` | 2 | `bookingCreateSchema` enum now `cash\|upi` only, so Zod rejects before the route's explicit check (`commission.test.js:179`, `payments.test.js:445`) |
| Leftover-state counts (admin stats 0 vs 1; tracking active 1 vs 0) | 2 | Cross-test pollution: OTP-blocked trips stuck in `accepted`/delivered-late; will clear once OTP tests are fixed |

**Affected files:** `payments` (8), `cod-settlement` (7), `commission-due` (7), `ratings` (6), `commission` (5), `delivered-at` (4), `admin-reports` (3), `admin` (2), `tracking` (2), `admin-notify`, `booking-offline`, `cancel`, `fixes`, `notifications` (1 each).

**Fix direction (requires your approval before I touch anything):** add a shared test helper that, after `in_transit`, fetches `booking.delivery_otp` from the customer detail endpoint and sends it with `delivered` — the pattern already exists in `tests/delivery-otp.test.js:105` and `bookings.test.js:176`; update the 2 `online` expectations to `validation_failed` (or keep an explicit pre-check if the distinct error code is desired).

**Flutter:** `flutter test` → **37/37 pass** (including callback popup, API config, update-check, admin eye-toggle).  
**Flutter analyze:** 1 info — `lib/screens/driver_home.dart:481` `use_build_context_synchronously` (ScaffoldMessenger after `await showDialog`; add `if (!mounted) return;` before it).

---

## 9. Flutter App

- Feature-complete for the OTP flow (customer sees code in booking-detail + tracking; driver input in home flow).
- Recent work verified in history: branding/icons, release signing via gitignored `key.properties`, callback popup (navigatorKey context fix), i18n sweep (~530 strings), push logging `23502` fix, CI migration commits 024/025.
- Uncommitted `firebase_core` bump (`^3.15.2`) is consistent with tests passing.
- `lib/main.dat` (11 KB, near-duplicate of `main.dart`) looks like an accidental copy — worth deleting.

---

## 10. Findings Ranked

### P0 — blocks CI / release (fix before next push)
1. **49 backend tests fail** — update helpers to pass delivery OTP (pattern exists) + fix 2 `online` expectations.
2. **2 ESLint errors** — remove unused `query` import (`deliveryOtp.js:14`); drop unused `res` binding (`fcm.js:128`).
3. **`terms.html` mirror drift** — copy FE → `public/` (or vice versa) so `cmp` passes.

### P1 — functional gap / data risk
4. **Web customers cannot see delivery OTP** — render `b.delivery_otp` in `booking-detail.html` (and tracking) when `status==='in_transit'`, mirroring Flutter.
5. **PII backup committed** — remove `backups/*.sql` from git history (filter-repo/BFG), extend `.gitignore` to `backups/*` (keep folder with `.gitkeep`).
6. **563 Android build artifacts tracked** — untrack (`git rm -r --cached`), extend `apnashift_app/.gitignore` with `android/.gradle/`, `android/app/build/`, `android/build/`, `**/gradle-wrapper.jar` etc. (stock Flutter ignores).

### P2 — hygiene / docs
7. **`openapi.yaml` stale** — regenerate for delivery OTP, announcements, app-updates, declines, tracking, maintenance.
8. Delete tracked junk: `x.tablename+`, `test_routes.js`, `lib/main.dat`; stop tracking `apk-build-error.log`.
9. Fix Flutter analyze info (`driver_home.dart:481` mounted guard).
10. Update `superAdminRoutes.js` header ("NOT MOUNTED" is outdated).
11. Consider untracking `public/driver.html` if legacy (keep `admin.html` per design).
12. **D1 host decision due before Oct 31** — Railway wind-down; pick option A–E from `docs/D1_HOST_OPTIONS.md`.

### Observations (no action needed now)
- CI production migrate `--service` name inconsistency (cosmetic).
- `google-services.json` tracked (accepted Firebase convention).
- Rate-limit tiering, additive migrations, idempotency keys, audit logging: solid.
- Dual-engine design with translator + parity tests: solid; `tests/mssql.test.js` remains CI-excluded by design.

---

## 11. Verification Commands Used

```powershell
cd apnashift-backend
npm run lint                                    # 2 errors
npx vitest run --exclude tests/mssql.test.js    # 24/38 files, 277/326
cd ..\apnashift_app
flutter analyze                                 # 1 info
flutter test                                    # 37/37 pass
```

Mirror check, env/example diff, tracked-secret scan, migration parity, OTP UI presence, and smoke-script coverage were verified via read-only scripts.

---

*End of audit. No files, databases, or configuration were modified.*

# ApnaShift — Full Project Audit (Start → Current State)

> **HISTORICAL SNAPSHOT (2026-10-24 audit · banner added 2026-12 Wave 3):**
> Iske baad Dec 2026 security waves chale — dependencies (PR #7), gitleaks CI
> (PR #8), security fixes H1–H3/M1/M4–M6 (PR #9), CI-truth + hygiene
> (PR #10, Wave 3). **Current status/audit:** `06_PROJECT_REVIEW.md`
> (security-fix workspace). "history rewrite pending" (§ exec summary) SEC-1
> ke under GitHub ticket #5223280 par track hoti hai.

**Repo:** `E:\ApnaShift_APP` · **Branch:** `main` · **HEAD:** `f858328` (2 commits ahead of origin — unpushed)  
**Audit date:** 2026-10-24 · **Fix pass:** 2026-10-26 (owner-approved; see §12) · **Mode:** MSSQL only — local `LAPTOP-0KTPRBS3\SQLEXPRESS01` / `ApnaShiftDB_test`

> **Status after fix pass (2026-10-26): all three CI gates are green.** Lint 0 errors · 347/347 tests · FE↔`public/` mirror clean. Everything is still uncommitted; nothing was pushed.

---

## Executive Summary

| Area | Verdict | Notes |
|---|---|---|
| Backend architecture | ✅ Strong | Clean layered design, Zod validation everywhere, dual-DB driver, additive-only migrations |
| Security | ✅ Mostly strong | No tracked `.env`, JWT min-32 check, parameterized SQL, rate limits; PII backup + 1211 build artifacts **untracked from the index** (history rewrite still pending) |
| DB (MSSQL canonical) | ✅ Good | Consolidated MSSQL schema covers all 25 tables; PG has 25 migrations; translator + dual-mode tests exist |
| Backend lint | ✅ **0 errors** (was 2) | `deliveryOtp.js` unused import removed; exit code 0 |
| Backend tests | ✅ **347/347 pass** (was 49 failing) | Shared OTP trip helper + 30s timeouts; 39/39 files |
| Frontend mirror sync | ✅ **clean** (was drifting) | `terms.html` synced FE → `public/`; all shared html/js hash-equal |
| Web frontend OTP UX | ✅ **done** (was a gap) | OTP card + copy in `booking-detail.html` + `tracking.html`; "Test: delivery" card hidden |
| Flutter app | ✅ Clean | 41/41 tests pass; analyze = **0 issues** (last info fixed 2026-10-26) |
| CI/CD pipeline | ⚠️ Gates green locally; not yet re-verified on GitHub | Last green GitHub run: Oct 20 — push the working tree to re-run. Railway wind-down ≈ **Oct 31 2026 (5 days)**; host decision still pending (`docs/D1_HOST_OPTIONS.md`) |
| Docs | ✅ Now current | README solid; `openapi.yaml` regenerated (2026-10-26, 100/100 operations); super-admin header corrected |

**Bottom line (2026-10-26):** The three red CI gates from the 2026-10-24 audit are fixed in the working tree and verified locally (lint clean, 347/347 tests, mirror clean, web OTP UI shipped, pool-crash risk closed, 1217 junk/PII paths untracked). Still open for the owner: push (nothing committed), PII dump history rewrite, D1 host choice before Oct 31, and `openapi.yaml` refresh.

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

### Lint failures (CI-blocking) — FIXED 2026-10-26
1. `src/services/deliveryOtp.js:14` — `query` imported from `../db.js` but **never used** (functions take pooled `q` param). → unused import removed.
2. `src/services/fcm.js:128` — `const res = await app.messaging().sendEachForMulticast(...)` — `res` never read (results taken from `batch.responses`). → resolved (FCM WIP branch).

`npm run lint` now exits 0 (0 errors, 0 warnings).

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
- **openapi.yaml stale**: ~~no `delivery_otp`, announcements, app-updates, decline, tracking, maintenance endpoints~~ **FIXED 2026-10-26** — spec regenerated, covers all 100 live operations (see §12).
- **superAdminRoutes.js header** ~~still says "NEW FILE, NOT MOUNTED"~~ **FIXED 2026-10-26** — header now describes the live dynamic-import mount in `app.js` (incl. Docker skip behaviour).

---

## 5. Web Frontend (`apnashift-frontend/` → `public/`)

- **Mirror drift (CI-blocking)**: `terms.html` line 273 `PAGE_I18N.meta_desc` differs between FE source and `public/` copy (wording only, 1 line).
- **Orphans in `public/`**: `admin.html` (intentional per `app.js` comment — owner page, **kept**) and `driver.html` (legacy — **untracked 2026-10-26**, file kept on disk + ignored).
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

**Flutter:** `flutter test` → **41/41 pass** (including callback popup, API config, update-check, admin eye-toggle).  
**Flutter analyze:** 0 issues — the `lib/screens/driver_home.dart:481` `use_build_context_synchronously` info (ScaffoldMessenger after `await showDialog`) was fixed 2026-10-26 with an `if (!mounted) return;` guard.

---

## 9. Flutter App

- Feature-complete for the OTP flow (customer sees code in booking-detail + tracking; driver input in home flow).
- Recent work verified in history: branding/icons, release signing via gitignored `key.properties`, callback popup (navigatorKey context fix), i18n sweep (~530 strings), push logging `23502` fix, CI migration commits 024/025.
- Uncommitted `firebase_core` bump (`^3.15.2`) is consistent with tests passing.
- `lib/main.dat` (11 KB, near-duplicate of `main.dart`) looks like an accidental copy — worth deleting.

---

## 10. Findings Ranked

### P0 — blocks CI / release (fix before next push)
1. ~~**49 backend tests fail** — update helpers to pass delivery OTP (pattern exists) + fix 2 `online` expectations.~~ **DONE 2026-10-26** — see §12 (347/347 pass).
2. ~~**2 ESLint errors** — remove unused `query` import (`deliveryOtp.js:14`); drop unused `res` binding (`fcm.js:128`).~~ **DONE** — lint exit 0.
3. ~~**`terms.html` mirror drift** — copy FE → `public/` (or vice versa) so `cmp` passes.~~ **DONE** — FE→public mirror verified clean (all `.html`/`.js` hash-equal).

### P1 — functional gap / data risk
4. ~~**Web customers cannot see delivery OTP** — render `b.delivery_otp` in `booking-detail.html` (and tracking) when `status==='in_transit'`, mirroring Flutter.~~ **DONE** — OTP card + copy button in both pages; test card hidden.
5. **PII backup committed** — `backups/*.sql` untracked from the index (kept on disk) + `.gitignore` extended to `backups/*.sql`. **Remaining: git history rewrite** (filter-repo/BFG) before any public push — the 2026-10-14 dump is still in past commits.
6. ~~**Android build artifacts tracked** — untrack (`git rm -r --cached`), extend `apnashift_app/.gitignore`.~~ **DONE** — 1211 `android/**/build/` files + `test_routes.js`, `x.tablename+`, `lib/main.dat`, `node_modules` vitest cache untracked (1217 files total); ignores verified with `git check-ignore`. Tracked file count: 1689 → 472.

### P2 — hygiene / docs
7. ~~**`openapi.yaml` stale** — regenerate for delivery OTP, announcements, app-updates, declines, tracking, maintenance.~~ **DONE 2026-10-26** — validated by script: 0 undocumented + 0 stale operations (100 live routes ↔ 88 paths; YAML parses clean).
8. ~~Delete tracked junk: `x.tablename+`, `test_routes.js`, `lib/main.dat`; stop tracking `apk-build-error.log`.~~ **DONE** — untracked + ignored (files kept on disk for you to delete manually).
9. ~~Fix Flutter analyze info (`driver_home.dart:481` mounted guard).~~ **DONE 2026-10-26** — `if (!mounted) return;` before the SnackBar; `flutter analyze` is now fully clean.
10. ~~Update `superAdminRoutes.js` header ("NOT MOUNTED" is outdated).~~ **DONE 2026-10-26** — header now matches the live dynamic-import mount + Docker skip; ESM parse verified.
11. ~~Consider untracking `public/driver.html` if legacy (keep `admin.html` per design).~~ **DONE 2026-10-26** — confirmed legacy (zero links in repo/CI/Docker/docs, no FE source, superseded by driver-login/dashboard, and its Delivered button has no OTP input so it cannot complete a delivery since `4c85f2c`); untracked + ignored, file kept on disk (`git add -f` to restore).
12. **D1 host decision due before Oct 31** — Railway wind-down; pick option A–E from `docs/D1_HOST_OPTIONS.md`.

### Fixed during the 2026-10-26 pass (were new findings)
13. ~~`await pool.connect()` sat **outside** `try` in 10 handlers (`admin.js:853,1099,1155,1244`, `driver.js:328`, `settlements.js:91,260,363,402,426`) — a pool exhaustion/DB outage threw straight out of the request handler (unhandled rejection → process exit) instead of a 500.~~ **DONE** — `let client; try { client = await pool.connect(); ...` + `if (client) client.release()` in `finally`.
14. ~~Vitest default 5s `testTimeout` aborted slow MSSQL tests mid-transaction, leaving open transactions that then deadlocked the next `truncateAll` (source of the intermittent 49 failures).~~ **DONE** — `vitest.config.js` now sets `testTimeout/hookTimeout: 30000`.
15. ~~Debug `console.log('[dbg-dt]...')` left in `src/routes/notifications.js`.~~ **DONE** — removed.

### Observations (no action needed now)
- CI production migrate `--service` name inconsistency (cosmetic).
- `google-services.json` tracked (accepted Firebase convention).
- Rate-limit tiering, additive migrations, idempotency keys, audit logging: solid.
- Dual-engine design with translator + parity tests: solid; `tests/mssql.test.js` remains CI-excluded by design.

---

## 11. Verification Commands Used

```powershell
cd apnashift-backend
npm run lint                                    # BEFORE: 2 errors  →  AFTER (2026-10-26): 0 errors, exit 0
npx vitest run --exclude tests/mssql.test.js    # BEFORE: 24/38 files, 277/326  →  AFTER: 39/39 files, 347/347
cd ..\apnashift_app
flutter analyze                                 # BEFORE: 1 info  →  AFTER: No issues found
flutter test                                    # 41/41 pass
```

Mirror check, env/example diff, tracked-secret scan, migration parity, OTP UI presence, and smoke-script coverage were verified via read-only scripts.

---

## 12. Fix Pass — 2026-10-26 (approved by owner)

All changes are **uncommitted in the working tree** (nothing was committed — owner decides when/what to push).

| # | Fix | Files |
|---|-----|-------|
| 1 | Removed debug `console.log('[dbg-dt]...')` | `src/routes/notifications.js` |
| 2 | Removed unused `query` import (lint) | `src/services/deliveryOtp.js` |
| 3 | `terms.html` mirror sync FE → `public/` | `apnashift-frontend/terms.html`, `apnashift-backend/public/terms.html` |
| 4 | **Test suite: 49 failed → 0.** New shared helper `tests/helpers/trip.js` (`deliveryOtp`, `driverStatus` — auto-attaches OTP for `delivered`); rewired 14 test files; updated 2 stale `unsupported_payment_method` assertions to `validation_failed` (ZOD rejects `payment_method:'online'` first). | `tests/helpers/trip.js` (new) + 14 test files + `vitest.config.js` (`testTimeout/hookTimeout: 30000` — the old 5s default aborted tests mid-transaction and caused the deadlocks) |
| 5 | **Web delivery OTP** — `booking-detail.html`: hidden `#otpSection` card with big OTP + copy button, shown only when `!driverOnly && status==='in_transit' && delivery_otp`; "Test: delivery" card now `hidden` by default. `tracking.html`: OTP box injected into trip details under the same condition, copy via `data-copy-otp`. | `apnashift-frontend/booking-detail.html`, `apnashift-frontend/tracking.html` (+ `public/` mirrors) |
| 6 | **Pool-crash risk** — `pool.connect()` moved inside `try` (with `let client;` + `if (client) client.release()`) in 10 handlers. | `src/routes/admin.js`, `src/routes/driver.js`, `src/routes/settlements.js` |
| 7 | **Repo hygiene** — untracked 1217 junk/PII paths (1211 `android/**/build/`, PII `backups/apnashift-main-*.sql`, `test_routes.js`, `x.tablename+`, `lib/main.dat`, vitest `results.json`); extended root + `apnashift_app/.gitignore`; staged the 2 new required test files. Files remain on disk. | `.gitignore`, `apnashift_app/.gitignore` |
| 8 | **`openapi.yaml` regenerated** — +19 missing operations (announcements CRUD + push, app-releases CRUD + push/latest, both SSE streams, driver decline, driver settlements, MSSQL health), delivery-OTP documented on `GET /api/bookings/{id}` (response `delivery_otp`) and `PATCH /api/driver/bookings/{id}/status` (`otp` + all 4 error codes). Verified by script: 0 undocumented, 0 stale, YAML parses (88 paths / 100 operations = the 100 live routes). | `apnashift-backend/openapi.yaml` |
| 9 | **`superAdminRoutes.js` header** — "NEW FILE, NOT MOUNTED / WIRING NEEDS PERMISSION" replaced with the live wiring (dynamic import + Docker skip) it actually uses. | `super-admin-module/backend/superAdminRoutes.js` (comment-only) |
| 10 | **Legacy `public/driver.html` untracked** — orphan (nothing links it; no FE source; superseded by driver-login/dashboard/register; its Delivered button has no OTP input → broken since `4c85f2c`). Kept on disk + ignored (`git add -f` restores). `admin.html` kept per design. | `apnashift-backend/.gitignore` |

**Post-fix verification (2026-10-26):** lint exit 0 · vitest **39/39 files, 347/347 tests** (~242s) · FE↔public mirror hash-clean · inline JS of both edited pages `node --check` clean · targeted re-run of the 6 affected route test files 48/48 · Flutter analyze = **0 issues**, tests 41/41 (info-level lint fixed) · openapi route-diff 0 undocumented / 0 stale + `yaml.safe_load` parses (88 paths / 100 operations) · `superAdminRoutes.js` ESM parse OK.

**Not done here (needs owner decision / separate effort):** git-history rewrite for the PII SQL dump · D1 host choice before Oct 31 · pushing the 2 existing commits + this working tree.

---

*Audit + fix pass complete. Working tree contains all fixes; nothing committed. MSSQL (`LAPTOP-0KTPRBS3\SQLEXPRESS01` / `ApnaShiftDB_test`) used for all test runs.*

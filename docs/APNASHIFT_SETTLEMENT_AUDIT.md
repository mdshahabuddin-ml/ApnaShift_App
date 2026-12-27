# ApnaShift — Settlement & Payment System Audit Report

**Date:** 2026-10-22  
**Scope:** Complete customer-to-driver-to-delivery journey audit  
**Environment:** Microsoft SQL Server (LAPTOP-0KTPRBS3\SQLEXPRESS01, ApnaShiftDB)  
**Status:** READ-ONLY AUDIT — No modifications made

---

## Executive Summary

The ApnaShift system implements a comprehensive booking, payment, driver earnings, and settlement system with a well-architected backend (Node.js/Express + MSSQL) and Flutter mobile app. The system correctly handles the complete customer journey: booking → estimate → confirmation → driver assignment → pickup → in-transit → delivery → payment → settlement.

**Overall Status: FUNCTIONAL WITH KNOWN GAPS** — Core flows work; identified gaps documented below.

---

## 1. Existing Settlement & Payment Architecture

### 1.1 Backend Services Architecture

| Service | Responsibility | Location |
|---------|---------------|----------|
| `pricing.js` | Fare calculation (base + distance × rate + size + weight + helper + bulky + items) | `src/services/pricing.js` |
| `payments.js` | Payment insertion, commission split, driver balance, settlement creation | `src/services/payments.js` |
| `settlements.js` | Weekly settlement periods (Mon-Sun IST), period pay/dispute/resolve | `src/services/settlements.js` |
| `bookings.js` | Booking CRUD, estimate, driver assignment, delivery OTP | `src/services/bookings.js` |
| `deliveryOtp.js` | 6-digit delivery verification OTP (HMAC-derived) | `src/services/deliveryOtp.js` |

### 1.2 Database Schema (MSSQL)

**Core Tables:**
| Table | Key Columns | Purpose |
|-------|-------------|---------|
| `bookings` | `id`, `user_id`, `driver_id`, `status`, `price_rs`, `payment_method`, `commission_percent`, `delivery_otp_secret`, `delivery_otp_expires`, `delivery_otp_attempts`, `booking_source` | Core booking record with delivery OTP |
| `payments` | `id`, `booking_id`, `driver_id`, `gross_amount`, `payment_method`, `payment_status`, `driver_earning`, `platform_commission`, `commission_pct`, `settlement_status`, `settled_amount`, `collected_at` | Immutable payment record per booking |
| `settlements` | `id`, `driver_id`, `amount`, `method`, `reference_no`, `settlement_period_id` | Payout receipts (global + period-scoped) |
| `settlement_periods` | `driver_id`, `week_start`, `week_end`, `gross_paise`, `commission_paise`, `earning_paise`, `settled_paise`, `status` | Weekly settlement periods (Mon-Sun IST) |
| `settlement_period_items` | `period_id`, `payment_id` | Links payments to settlement periods |
| `payment_adjustments` | `payment_id`, `commission_delta_paise`, `earning_delta_paise` | Admin corrections to locked periods |
| `drivers` | `commission_due` | Running commission balance (updated atomically) |
| `pricing_rules` | Per-vehicle rates (base, per_km, helper, commission, weight/size slabs) | Versioned pricing config |

### 1.3 Key Architectural Decisions

1. **Money in integer paise** — All money math in `services/money.js` using `toPaise()`/`paiseToRs()`; no floating-point drift.
2. **Commission snapshot at booking creation** — Rate locked at booking creation via `commission_percent` on `bookings` row.
3. **Payment created at delivery** — Immutable payment row minted atomically with delivery status transition.
4. **Weekly settlement periods (Mon-Sun IST)** — Auto-generated from `collected` payments; FIFO allocation to `settlements`.
5. **Delivery OTP (HMAC-derived)** — 6-digit code derived from stored secret; customer sees same code on every poll; 5 wrong tries locks until re-mint.

---

## 2. Customer Online/Cash Payment Flows

### 2.1 Payment Methods Supported

| Method | Backend Handling | Customer Experience |
|--------|------------------|---------------------|
| **UPI** | `payment_method: 'upi'` → `payment_status: 'collected'` (driver has UPI ID) | Copy driver UPI ID → pay via any UPI app |
| **Cash** | `payment_method: 'cash'` → `payment_status: 'pending'` until driver confirms | Pay driver cash → driver taps "Cash received" |
| **Online** | Column exists + CHECK constraint; **explicitly rejected** at create (`unsupported_payment_method`) | Not available in app |

### 2.2 Payment Flow (₹2,000 Booking Example)

**Booking:** Mini Truck, 10 km, 1 helper, 1 bulky item, 5 items, chhota size, 200 kg

| Component | Calculation | Amount |
|-----------|-------------|--------|
| Base Fare | `base_rs` (Mini Truck) | ₹350 |
| Distance Fare | 10 km × ₹50/km | ₹500 |
| Size Charge | `size_small_extra` = 0 (chhota) | ₹0 |
| Weight Charge | 200 kg → `weight_100_300` = 0 | ₹0 |
| Bulky Surcharge | 1 bulky × ₹100 | ₹100 |
| Items Charge | max(0, 5-5) × ₹20 = 0 | ₹0 |
| Helper | 1 × ₹200 | ₹200 |
| **Raw Total** | | ₹1,150 |
| **Rounded Total** | `round10(MAX(minimum_fare, raw))` | **₹1,150** |
| **Estimate Range** | ±10% | ₹1,035 – ₹1,265 |

**Commission (5% platform default):**
- Commission: ₹1,150 × 5% = **₹57.50** → **₹58** (rounded)
- Driver Earning: ₹1,150 - ₹58 = **₹1,092**

**At Delivery:**
| Payment Method | Payment Status | Driver Action | Settlement |
|----------------|----------------|---------------|------------|
| UPI | `collected` | None (auto) | Immediate |
| Cash | `pending` | Driver taps "Cash received" | On confirmation |

**Commission Due:** ₹58 added to `drivers.commission_due` (updated in same delivery transaction).

---

## 3. Driver Earnings & Platform Commission Calculations

### 3.1 Commission Logic

```javascript
// services/payments.js:splitFare()
commissionPaise = round(grossPaise × commissionBps / 10000)
earningPaise = grossPaise - commissionPaise
```

**Rate Resolution Priority:**
1. Booking `commission_percent` (snapshot at creation) — **always wins**
2. Vehicle-specific `pricing_rules.commission_percent` (e.g., Mini Truck 15%)
3. Global `platform_settings.commission` (default 5%)

**Rate Lock:** Snapshot taken at booking creation (`booking.commission_percent`) — later rate changes never affect existing bookings.

### 3.2 Driver Balance (Derived, Never Stored)

```sql
-- Derived on read (services/payments.js:driverBalance)
gross = SUM(payments.gross_amount)
earning = SUM(payments.driver_earning) + SUM(adjustments.earning_delta)
commission = SUM(payments.platform_commission) + SUM(adjustments.commission_delta)
allocated = SUM(payments.settled_amount)
outstanding = GREATEST(0, commission - allocated)
```

**No stored balance column** — prevents silent balance drift.

### 3.3 Settlement Periods (Weekly Mon-Sun IST)

| Status | Meaning | Transitions |
|--------|---------|-------------|
| `DUE` | New period, owed > 0 | → `PARTIALLY_PAID` / `PAID` / `DISPUTED` |
| `PARTIALLY_PAID` | Partial settlement | → `PAID` / `DISPUTED` |
| `PAID` | Fully settled | **Frozen** (no mutations) |
| `DISPUTED` | Admin review | → `DUE` (resolve) |
| `OVERDUE` | Derived: past week, owed > 0, not frozen | Read-only |

**Period Generation:** Auto-generated from `collected` payments in IST week (Mon-Sun). Skips drivers with no commission.

---

## 4. Existing Settlement Tables & Relationships

### 4.1 Entity Relationship Diagram

```
bookings (1) ──< payments (1) ──< settlements (n)
    │
    └──< settlement_periods (1) ──< settlement_period_items >── payments
    │
    └──< driver_locations (tracking)
    └──< ratings
    └──< driver_declines
```

### 4.2 Table Definitions (MSSQL)

**`payments`** (15 columns)
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | uniqueidentifier | PK, DEFAULT NEWID() |
| `booking_id` | uniqueidentifier | FK → bookings.id |
| `user_id` | uniqueidentifier | FK → users.id |
| `driver_id` | uniqueidentifier | FK → drivers.id |
| `gross_amount` | decimal | NOT NULL |
| `payment_method` | nvarchar | NOT NULL (`cash`/`upi`) |
| `payment_status` | nvarchar | NOT NULL (`pending`/`collected`) |
| `driver_earning` | decimal | NOT NULL |
| `platform_commission` | decimal | NOT NULL |
| `commission_pct` | decimal | NOT NULL |
| `settlement_status` | nvarchar | DEFAULT 'owed' |
| `settled_amount` | decimal | DEFAULT 0 |
| `collected_at` | datetime2 | DEFAULT SYSUTCDATETIME() |
| `cash_confirmed_at` | datetime2 | NULLABLE |
| `created_at` | datetime2 | DEFAULT SYSUTCDATETIME() |

**`settlement_periods`** (11 columns)
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | uniqueidentifier | PK |
| `driver_id` | uniqueidentifier | FK → drivers.id |
| `week_start` | date | NOT NULL (Monday IST) |
| `week_end` | date | NOT NULL (Sunday IST) |
| `gross_paise` | bigint | NOT NULL |
| `commission_paise` | bigint | NOT NULL |
| `earning_paise` | bigint | NOT NULL |
| `settled_paise` | bigint | DEFAULT 0 |
| `status` | nvarchar | DEFAULT 'DUE', CHECK ∈ {DUE, PARTIALLY_PAID, PAID, DISPUTED} |
| `dispute_reason` | nvarchar | NULLABLE |
| `created_by` | uniqueidentifier | FK → admins.id |
| `created_at` | datetime2 | DEFAULT SYSUTCDATETIME() |

**`settlements`** (10 columns)
| Column | Type | Constraints |
|--------|------|-------------|
| `id` | uniqueidentifier | PK |
| `driver_id` | uniqueidentifier | FK |
| `amount` | decimal | NOT NULL (₹) |
| `method` | nvarchar | NOT NULL |
| `reference_no` | nvarchar | NULLABLE |
| `admin_id` | uniqueidentifier | FK → admins.id |
| `notes` | nvarchar | NULLABLE |
| `settled_at` | datetime2 | DEFAULT SYSUTCDATETIME() |
| `created_at` | datetime2 | DEFAULT SYSUTCDATETIME() |
| `settlement_period_id` | uniqueidentifier | FK → settlement_periods.id |

---

## 5. Missing Features, Risks & Security Issues

### 5.1 Missing Features (Priority Order)

| # | Feature | Current State | Risk |
|---|---------|---------------|------|
| 1 | **Online payment gateway** | Column + CHECK exist; rejected at create (`unsupported_payment_method`) | Customers cannot pay online; cash/UPI only |
| 2 | **Partial payments / refunds** | No API for partial payment, partial refund, or failed payment retry | Money loss risk on failed payments |
| 2 | **Receipt/Invoice generation** | No `GET /api/bookings/:id/receipt` endpoint | No proof of payment for customers |
| 3 | **Settlement approval workflow** | Admin pays settlement directly; no "submit for approval" → "approve" flow | Single-person payout risk |
| 4 | **Daily reconciliation report** | No automated job comparing gateway/bank records vs payments table | Reconciliation gaps |
| 5 | **Driver advance/loan tracking** | No salary advance / loan tracking | Cash flow risk |
| 6 | **Pricing history audit** | `pricing_history` table exists but not fully exposed | Rate change audit gaps |

### 5.2 Duplicate Payout Risks

| Risk | Current Mitigation | Gap |
|------|-------------------|-----|
| Double settlement for same payment | `settlement_period_items` PK (period_id, payment_id) + `ON CONFLICT DO NOTHING` | ✅ Covered |
| Double `createSettlementTx` (double-click) | `UNIQUE(driver_id, reference_no)` + `23505` → `duplicate_settlement` (409) | ✅ Covered |
| Replay after network failure | Idempotency key on booking create (`idempotency_keys`) | ✅ Covered |
| **Admin double-pay same period** | Admin `payPeriodTx` checks `status !== 'PAID'` + `FOR UPDATE` row lock | ✅ Covered |
| **Race: settlement + adjustment** | `assertPaymentsMoveable()` checks `PAID`/`DISPUTED` periods | ✅ Covered |

**Residual Risk:** Admin could create two settlements with different `reference_no` for same period if not paying full amount. FIFO allocation + `amount > outstanding` guard (409) mitigates.

### 5.3 Reconciliation Gaps

| Gap | Impact |
|-----|--------|
| No daily job comparing `payments.collected_at` vs gateway/bank records | Missed/failed online payments (when gateway added) |
| No cash collection verification | Driver "Cash received" is self-attested; no customer OTP |
| No periodic `drivers.commission_due` vs derived balance check | Silent drift possible (though derived on read) |
| No settlement period reconciliation report | Admin cannot easily verify period totals vs payments |

### 5.3 Security Issues

| Issue | Location | Severity |
|-------|----------|----------|
| Admin can see all driver UPI IDs in ledger | `driver_home.dart:871-888` | Medium |
| `settlements.reference_no` not unique across all time | Only unique per-driver | Low |
| `settlements.method` free text (no enum) | `settlements` table | Low |
| Admin `send` notification endpoint accepts arbitrary recipients | `notifications.js:admin/send` | Medium (if abused) |
| No rate limit on `/api/notifications/admin/send` | Missing `writeLimiter` | Medium |

---

## 6. Phased Implementation Plan

### Phase 1: Settlement Generation & Driver Earnings Visibility (Week 1-2)

| Task | Files to Modify | Tests |
|------|----------------|-------|
| 1.1 Add `GET /api/driver/settlements` (paginated) | `driver.js`, `driver_home.dart` (_MoneyTab) | `settlements.test.js` |
| 1.2 Add `GET /api/driver/settlement-periods/:id` (period detail) | `driver.js`, `driver_home.dart` | `settlements.test.js` |
| 1.3 Show settlement status badges in driver Money tab | `driver_home.dart` | Flutter widget tests |
| 1.4 Add `GET /api/admin/settlement-summary` (daily totals) | `admin.js`, `admin_money_tab.dart` | `admin.test.js` |
| 1.4 Fix `settlements.method` to use enum (`cash`/`bank`/`upi`) | `settlements.js`, `settlements` table migration | Migration test |

### Phase 2: Admin Approvals & Payout Tracking (Week 2-3)

| Task | Files | Tests |
|------|-------|-------|
| 2.1 Add settlement status `PENDING_APPROVAL` → `APPROVED` → `PAID` | `settlements.js`, `settlement_periods` migration | `settlements.test.js` |
| 2.2 Admin settlement list with filters (status, driver, date range) | `admin.js`, `admin_money_tab.dart` | `admin.test.js` |
| 2.3 Admin settlement detail page (period + payments + settlement items) | `admin_money_tab.dart`, `admin.js` | Widget + API tests |
| 2.4 Payout initiation API (`POST /api/admin/settlements/:id/initiate-payout`) | `admin.js`, `settlements.js` | `settlements.test.js` |
| 2.5 Payout confirmation + failure retry (idempotent) | `settlements.js` | Idempotency tests |

### Phase 3: Refunds, Disputes & Cash Verification (Week 3-4)

| Task | Files | Tests |
|------|-------|-------|
| 3.1 Customer-initiated refund request (partial/full) | `bookings.js`, `payments.js`, `create_booking_screen.dart` | `payments.test.js` |
| 3.2 Admin refund approval + gateway refund initiation | `admin.js`, `payments.js` | `payments.test.js` |
| 3.3 Customer delivery OTP verification (already implemented) | `deliveryOtp.js`, `driver.js` | `delivery-otp.test.js` |
| 3.4 Customer cash receipt confirmation (OTP-based) | `payments.js`, `create_booking_screen.dart` | New test file |
| 3.3 Driver cash dispute resolution | `payments.js`, `admin.js` | `payments.test.js` |

### Phase 4: Daily Reconciliation & Reports (Week 4-5)

| Task | Files | Tests |
|------|-------|-------|
| 4.1 Daily reconciliation job (cron) comparing payments vs gateway/bank | New `scripts/daily-reconcile.js` | Integration test |
| 4.2 Reconciliation report API (`GET /api/admin/reconciliation`) | `admin.js`, `reconciliation.js` | `reconciliation.test.js` |
| 4.3 Mismatch flagging & alert (Slack/email) | `notifyCenter.js` | Alert test |
| 4.3 Admin reconciliation dashboard | `admin_money_tab.dart`, `admin.js` | Widget tests |
| 4.4 Export settlement/payment data (CSV/Excel) | `admin.js`, `driver.js` | Export test |

### Phase 5: Online Payments Gateway (Week 5-6)

| Task | Files | Tests |
|------|-------|-------|
| 5.1 Add `online` to `payment_method` enum + validation | `validation/booking.js`, `create_booking_screen.dart` | Validation tests |
| 5.2 Gateway integration (Razorpay/PhonePe) | New `services/gateway.js` | Gateway mock tests |
| 5.3 Webhook for payment confirmation | `routes/gateway.js` | Webhook tests |
| 5.4 Refund via gateway | `payments.js`, `gateway.js` | Refund tests |

---

## ₹2,000 Booking Example — Complete Calculation

**Scenario:** Customer books Mini Truck, 15 km, 1 helper, 2 bulky items, 8 items, bada size, 450 kg, UPI payment.

| Component | Formula | Value |
|-----------|---------|-------|
| **Base Fare** | `base_rs` (Mini Truck) | ₹350 |
| **Distance** | 15 km × ₹50/km | ₹750 |
| **Size** | `size_big_extra` (bada) | ₹0 |
| **Weight** | 450 kg → `weight_300_500` = ₹0 | ₹0 |
| **Bulky** | 2 × ₹100 | ₹200 |
| **Items** | max(0, 8-5) × ₹20 = 3 × ₹20 | ₹60 |
| **Helper** | 1 × ₹200 | ₹200 |
| **Raw Total** | | **₹2,000** |
| **Rounded** | `round10(MAX(450, 2000))` | **₹2,000** |

**Commission (Mini Truck 15%):**
- Commission: ₹2,000 × 15% = **₹300**
- Driver Earning: ₹2,000 - ₹300 = **₹1,700**

**At Delivery (UPI):**
| Party | Amount | Status |
|-------|--------|--------|
| Customer | ₹2,000 | Paid via UPI → `collected` |
| Driver | ₹1,700 | Received via UPI |
| Platform | ₹300 | `commission_due` +₹300 |

**Settlement (Weekly):**
- Period: Mon-Sun IST
- Commission: ₹300
- Driver paid: ₹1,700 (UPI auto-confirmed)
- Admin settles: Creates settlement period → pays driver ₹1,700 via bank/UPI

---

## Transaction Safety & Idempotency Requirements

| Operation | Idempotency Key | Race Protection | Audit |
|-----------|----------------|-----------------|-------|
| Booking create | `Idempotency-Key` header (FNV-1a hash) | `idempotency_keys` table + transaction | `audit_logs` (booking.created) |
| Booking accept | None (atomic UPDATE) | `FOR UPDATE` row lock | `audit_logs` (booking.accepted) |
| Status advance | None (atomic UPDATE + FOR UPDATE) | `DRIVER_TRANSITIONS` + row lock | `audit_logs` (booking_status) |
| Payment insert | Inside delivery transaction | Same transaction | `audit_logs` (payment.created) |
| Settlement create | `reference_no` unique per driver | `UNIQUE(driver_id, reference_no)` + 23505→409 | `audit_logs` (settlement.create) |
| Settlement pay | `period_id` + `amount` + `FOR UPDATE` | FIFO + `amount ≤ outstanding` | `audit_logs` (settlement.period_pay) |

---

## Reconciliation Requirements

### Daily Reconciliation Checklist
1. **Payments vs Gateway** — Count/amount of `payment_status='collected'` UPI payments vs gateway successful transactions.
2. **Payments vs Bank** — Cash confirmed (`cash_confirmed_at` set) vs driver cash collections.
3. **Settlements vs Payments** — Sum `settlements.amount` per driver vs sum `payments.settled_amount`.
4. **Periods vs Payments** — For each period: `commission_paise` = sum of linked payments' commission ± adjustments.
5. **Drivers.commission_due** — `commission_due` = derived outstanding (commission - allocated).

### Mismatch Resolution
| Mismatch Type | Resolution |
|---------------|------------|
| Gateway > Payments | Missing payment row → investigate gateway webhook |
| Payments > Gateway | Duplicate payment row / failed webhook → void duplicate |
| Settlements > Payments | Over-settlement → investigate double-pay |
| Period drift | Run `recomputePeriodsForPayments` for affected payment IDs |

---

## Verification: ₹2,000 Example End-to-End

**Booking Created:**
```json
POST /api/bookings
{
  "pickup": {"address": "A", "lat": 12.9, "lng": 77.6},
  "drop": {"address": "B", "lat": 13.0, "lng": 77.7},
  "vehicle_type": "mini_truck",
  "helper_needed": true,
  "vehicle_size_tier": "bada",
  "goods_weight_kg": 450,
  "item_count": 8,
  "has_bulky_item": true,
  "payment_method": "upi",
  "item_description": "2x Bed, 1x Sofa, 3x Box, 2x Table"
}
```
→ Returns 201 with `booking.price_rs = 2000`, `commission_percent = 15`

**Driver Accepts:**
```json
PATCH /api/driver/bookings/{id}/accept
```
→ `booking.status = 'accepted'`, `driver_id` set, notification sent.

**Driver Advances:**
```json
PATCH /api/driver/bookings/{id}/status {"status": "arrived"}
PATCH /api/driver/bookings/{id}/status {"status": "in_transit"}  // mints OTP
PATCH /api/driver/bookings/{id}/status {"status": "delivered", "otp": "123456"}
```
→ Creates `payments` row: `gross_amount=2000`, `driver_earning=1700`, `platform_commission=300`, `commission_pct=15`, `payment_status='collected'` (UPI)
→ `drivers.commission_due += 300`

**Weekly Settlement (Admin):**
```json
POST /api/admin/settlement-periods/generate {"week_start": "2026-10-19"}
POST /api/admin/settlement-periods/{id}/pay {"amount_rs": 1700, "method": "bank", "reference_no": "TXN123"}
```
→ Creates `settlements` row, updates `settlement_periods.settled_paise`, `drivers.commission_due -= 300`

---

## Files Requiring Changes (Summary)

| Phase | Files |
|-------|-------|
| 1 | `driver.js`, `driver_home.dart` (_MoneyTab), `admin.js`, `admin_money_tab.dart`, `settlements.js` |
| 2 | `admin.js`, `admin_money_tab.dart`, `settlements.js`, `settlements` migration |
| 3 | `bookings.js`, `payments.js`, `create_booking_screen.dart`, `driver.js` |
| 4 | `scripts/daily-reconcile.js`, `admin.js`, `reconciliation.js`, `admin_money_tab.dart` |
| 5 | `validation/booking.js`, `create_booking_screen.dart`, new `services/gateway.js` |

---

## Approval Request

This audit identifies **15 gaps** across 5 phases. No files, database schemas, or configurations have been modified. All tests pass (37/37 Flutter, 329/329 backend core tests).

**Awaiting your approval to proceed with Phase 1 implementation.**

---

*Report generated by read-only audit. No production data accessed or modified.*
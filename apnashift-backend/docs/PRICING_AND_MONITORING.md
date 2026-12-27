# Pricing Engine v3 and System Monitoring

## 1. Pricing engine (customer charge calculation)

```
Subtotal       = Base Fare + (Distance × Rate/km) + Vehicle Adjustment
               + Load Adjustment + Helper Charge + Other Approved Charges
               (+ Minimum-fare / rounding adjustment, shown as its own line)
Customer Total = Subtotal + Tax
```

| Component | How it is computed | Where the rate is set |
|---|---|---|
| Base fare | per vehicle | `pricing_rules.base_rs` (admin: `PUT /api/admin/pricing-rules`) |
| Distance | route km × rate/km. km comes from the maps provider abstraction (`services/distance.js`: haversine × 1.3 or Google, via `DISTANCE_PROVIDER`) | `pricing_rules.per_km_rs` |
| Vehicle adjustment | vehicle type + capacity tier (`chhota` / `bada`) | `pricing_rules.size_small_extra` / `size_big_extra` |
| Load adjustment | weight slab + items beyond free count + bulky surcharge | `pricing_rules.weight_*`, settings `pricing.extra_item_charge_paise`, `pricing.free_item_count`, `pricing.bulky_charge_paise` |
| Helper charge | helpers × rate (max helpers is configurable) | `pricing_rules.helper_rs`, setting `pricing.max_helpers` |
| Toll | flat, when the customer marks a tolled route | `pricing.toll_flat_paise` |
| Parking | flat, when paid parking is needed | `pricing.parking_charge_paise` |
| Stairs / floor | floors × rate, only for pickup/drop without a lift | `pricing.stairs_per_floor_paise` |
| Extra waiting | (minutes − free minutes) × rate | `pricing.free_waiting_minutes`, `pricing.waiting_per_minute_paise` |
| Special handling | flat, for fragile/valuable goods | `pricing.special_handling_paise` |
| Tax | subtotal × percent | `pricing.tax_percent` |

The `pricing.*` settings are edited in the admin Control Center:
`PUT /api/admin/control-center/settings/:key` (super_admin, validated, versioned, audited).
Money settings are in **paise**.

**Defaults keep old prices.** All new charges and tax default to 0, and the bulky/item
defaults equal the old hard-coded values, so quotes are identical until an admin sets a rate.

### API

- `POST /api/pricing/quote` (public): itemized quote.
- `POST /api/bookings/estimate-price`: same engine. It keeps every legacy field and adds `breakdown`.
- `GET /api/pricing/rates` (public): every rate that can be charged.

Optional request fields (all default to 0 / false): `helper_count`, `pickup_floor`, `drop_floor`,
`pickup_has_lift`, `drop_has_lift`, `waiting_minutes`, `needs_parking`, `toll_route`,
`special_handling`. Legacy `helper_needed: true` counts as 1 helper.

**Validation:** requests are validated with Zod (`validation/booking.js`). Responses are checked
against a Zod contract (`validation/pricing.js`), which also verifies that the lines sum to the
subtotal and that subtotal + tax = total. Node has no Pydantic; Zod is the equivalent.

**Stored with each booking:** `bookings.price_breakdown` (JSON). It is frozen at creation and
returned as `price_breakdown` on booking APIs. `price_rs` equals the breakdown total.

Known follow-up: commission is calculated on `price_rs`. Once tax is set above 0, decide whether
commission should exclude tax.

## 2. System monitoring dashboard

Page: `/admin-monitoring.html` (Admin Home → System Monitoring). Admins only: any admin or
super_admin. Customers and drivers get 403.

| Feature | Source |
|---|---|
| Error catalog | Every API response with status ≥ 400, recorded by `middleware/monitor.js` after the response is sent. Errors are grouped by code + method + route, with count, first seen, last seen, severity, category and status (open / acknowledged / resolved / ignored). A resolved error that happens again reopens. Unknown URLs are grouped into one row. |
| Central exception handling | The error handler in `app.js` passes the real exception to the monitor, so database failures are classified as `database` / critical. |
| Activity log | Every successful write request and every login: who (user type + id), action, entity + id, method, route, status, IP, user agent, time. Searchable and filterable by text, user type, method, IP and date range. GPS location pings are excluded. |
| Alerts | Types: server, database, booking, payment, security. Each alert has a severity and a status (open → acknowledged → resolved). Repeats of an unresolved alert increase its count instead of creating a new alert. |

**Alert sources**
- Server errors (5xx) → server / booking / payment / database alert, depending on the route and the error.
- Security: 10 failed logins from one IP within 5 minutes; 20 denied admin requests; any rate-limit hit.
- Health checks every 60 s (`services/monitoringTicker.js`):
  - database outage, recorded with its duration once the database is back
  - bookings still unassigned after 30 minutes
  - cash payments still pending after 48 hours
  - API process memory above 1024 MB

  Configure with `MONITOR_INTERVAL_MS`, `MONITOR_STALE_BOOKING_MIN`,
  `MONITOR_STALE_PAYMENT_HOURS`, `MONITOR_RSS_ALERT_MB`.
- Admins can also raise an alert by hand: `POST /api/admin/monitoring/alerts`.

**Admin notification:** each new alert is pushed as a `system_alert` event on the admin live
stream (`GET /api/admin/bookings/stream`). The dashboard shows it as a pop-up and refreshes.
There is no email or SMS channel.

**Privacy:** request bodies, query strings, tokens and passwords are never stored. Phone-like
numbers and emails are masked in error messages.

### API (all under `/api/admin/monitoring`, admin token required)

| Method | Path | Notes |
|---|---|---|
| GET | `/summary` | counts for the dashboard tiles |
| GET | `/errors` | filters: `status`, `severity`, `category`, `q`, `page`, `limit` |
| PATCH | `/errors/:id` | `{ status, notes? }` |
| GET | `/activity` | filters: `q`, `actor_type`, `actor_id`, `entity`, `method`, `ip`, `from`, `to`, `page`, `limit` |
| GET | `/alerts` | filters: `type`, `status`, `severity`, `page`, `limit` |
| POST | `/alerts` | `{ type, severity, title, message? }` |
| PATCH | `/alerts/:id` | `{ status: "acknowledged" \| "resolved" }`; 409 if the alert is already resolved |

## Migrations

All migrations are additive and idempotent.

| MSSQL | PostgreSQL (CI) | Contents |
|---|---|---|
| `db/mssql/015_price_breakdown.sql` | `db/migrations/028_price_breakdown.sql` | `bookings.price_breakdown`; MSSQL also adds `pricing` to the `admin_settings` category check |
| `db/mssql/016_monitoring.sql` | `db/migrations/029_monitoring.sql` | `error_catalog`, `activity_logs`, `system_alerts` |

Apply to the local database with `npm run db:migrate:mssql`.

## Tests

| File | Covers |
|---|---|
| `tests/pricing-engine.test.js` | each pricing component, the final total, parity with the old engine |
| `tests/pricing-api.test.js` | endpoints, admin-set rates, stored breakdown, idempotency |
| `tests/monitoring.test.js` | classification, catalog, activity search, alert lifecycle, admin notification, security thresholds, health checks |

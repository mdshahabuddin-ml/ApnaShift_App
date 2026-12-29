# apnashift_app — ApnaShift Flutter app

Customer/driver/admin ek hi app: booking (pickup/mini truck/mini tractor),
live tracking, driver flow, admin + super-admin panels. Website parity
(`apnashift-frontend/` ke pages) — same API, same `api-config` rules.

## Run

```powershell
# Android emulator (bina flag ke — debug default http://10.0.2.2:3000)
flutter run

# Real phone (same WiFi, laptop LAN IP se)
flutter run --dart-define=API_BASE_URL=http://<laptop-LAN-IP>:3000
```

- Release build me `API_BASE_URL` **zaroori** hai — warna app fail-fast
  (`api_base_url_missing`) hota, galat URL par chup-chaap nahi jata.
- Backend laptop par: root README ka "Local verify" section dekho.

## Test (Wave 4 D3 — CI job `CI FAIL? -> flutter-test`)

```powershell
flutter pub get
flutter analyze     # 0 issues expected
flutter test        # widget + unit tests (48+)
```

- Screen tests `test/` me hain — start point `create_booking_screen_test.dart`
  (validation cascade, item stepper, PIN fallback) + pure-logic tests
  (`kPinRe`, `stable_hash`, `api_config` ityadi).
- Tests me network nahi chalta: flutter_test ka mock HTTP har request ko
  non-2xx deta hai (initState ka geo/config call deterministic `_mapFailed`
  card banata hai).

## Structure (lib/)

- `screens/` — har page ka widget (website pages ke parity me)
- `api/` — thin clients over shared `ApiClient` (Bearer + `ok:true` check)
- `auth/` — session/token stores (customer, driver, admin — memory ya
  secure storage)
- `services/` — FCM push, SSE, foreground location, announcements
- `config/api_config.dart` — base URL resolution (dart-define / platform
  default / same-origin); koi page production URL hardcode nahi karta

`debugPrint` sirf `kDebugMode` ke andar (M22) — release build me silent.

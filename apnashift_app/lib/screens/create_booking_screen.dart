import 'dart:async';
import 'dart:math';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api/api_client.dart';
import '../api/bookings_api.dart';
import '../api/geo_api.dart';
import '../auth/session.dart';
import '../models/booking.dart';
import '../settings/app_settings.dart';
import '../services/announcement_store.dart';
import '../util/stable_hash.dart';
import '../util/user_error.dart';
import '../widgets/app_scaffold.dart';
import 'booking_detail_screen.dart';
import 'map_widgets.dart';

/// Booking create — apnashift-frontend/booking.html parity (mobile layout).
/// Address + lat/lng (suggestion or manual), date/time optional, vehicle,
/// UPI/Cash, helper, item desc. Get Estimate -> fare, Confirm -> detail.
/// Validations mirror backend zod (validation/booking.js).
class CreateBookingScreen extends StatefulWidget {
  final Session session;
  final AppSettings settings;
  const CreateBookingScreen(
      {super.key, required this.session, required this.settings});

  // PIN Code fallback: 6-digit Indian PIN, pehla digit 1-9. Widget class par
  // public (D3 tests isse directly exercise karte hain); State use karta hai.
  static final RegExp kPinRe = RegExp(r'^[1-9][0-9]{5}$');

  @override
  State<CreateBookingScreen> createState() => _CreateBookingScreenState();
}

class _CreateBookingScreenState extends State<CreateBookingScreen> {
  final _pickupAddr = TextEditingController(text: '');
  final _pickupLat = TextEditingController(text: '22.7196');
  final _pickupLng = TextEditingController(text: '75.8577');
  final _dropAddr = TextEditingController(text: '');
  final _dropLat = TextEditingController(text: '22.7296');
  final _dropLng = TextEditingController(text: '75.8677');
  final _item = TextEditingController();
  final _customName = TextEditingController();
  // PIN Code fallback (map unavailable): 6-digit Indian PINs, validated with
  // ^[1-9][0-9]{5}$ and embedded in the address text ("addr — PIN 452001"),
  // so API contracts + DB schema are untouched. No PIN lookup exists, so
  // city/district/state stay manual. Fare only from backend estimate.
  final _pickupPin = TextEditingController();
  final _dropPin = TextEditingController();
  bool _pinMode = false;
  bool _mapFailed = false;
  // Items to Shift (mandatory): common catalog + custom, qty 0..20.
  static const List<String> kCatalog = [
    'Bed',
    'Sofa',
    'Table',
    'Chair',
    'Refrigerator',
    'Washing Machine',
    'Box',
    'Almari / Wardrobe',
  ];
  final Map<String, int> _items = {for (final n in kCatalog) n: 0};
  final List<({String name, int qty})> _custom = [];
  DateTime? _date;
  TimeOfDay? _time;
  String _vehicle = 'pickup';
  String _pay = 'upi';
  bool _helper = false;
  // Pricing v2 (website parity — create-booking.html): size tier, approx
  // weight, bulky surcharge. item_count is DERIVED from the item picker
  // (_totalItems) so the app can never disagree with what the user selected.
  String _size = 'chhota';
  final _weight = TextEditingController(text: '0');
  bool _bulky = false;
  // Har intent ka alag nonce — double-tap/network-retry par key same rehti
  // hai (backend replay karta hai), aur confirm HONE PAR bhi rotate hoti hai
  // taaki doosri (chahe same-dikne wali) booking kabhi purani ki replay na
  // ho. Non-final isi liye: success ke baad nayi value chahiye.
  String _idemSession = _freshIdemNonce();

  static String _freshIdemNonce() =>
      DateTime.now().microsecondsSinceEpoch.toRadixString(36);

  PriceEstimate? _quote;
  String? _error;
  String? _fieldError;
  bool _estimating = false;
  bool _booking = false;
  List<GeoPlace> _pickSug = [];
  List<GeoPlace> _dropSug = [];
  Timer? _deb;
  // Last suggestion-picked address text (per field). Address edit karne
  // par coords stale ho jate hain — ye track karke warning dikhate hain.
  String? _pickPicked;
  String? _dropPicked;

  late final BookingsApi _api = BookingsApi(widget.session.api);
  late final GeoApi _geo = GeoApi(widget.session.api);
  String _tiles = kOsmTiles;

  @override
  void initState() {
    super.initState();
    // Maintenance block card live rahe — store update par rebuild.
    AnnouncementStore.instance.addListener(_storeChanged);
    widget.session.api.get('/api/geo/config').then((cfg) {
      final tpl =
          (cfg['tiles'] is Map) ? (cfg['tiles'] as Map)['template'] : null;
      if (tpl is String && tpl.isNotEmpty && mounted) {
        setState(() => _tiles = tpl);
      }
    }).catchError((_) {
      // Map service unreachable — offer PIN fallback (values preserved).
      if (mounted) setState(() => _mapFailed = true);
    });
  }

  /// Manual map retry (existing values preserved).
  Future<void> _retryMap() async {
    try {
      final cfg = await widget.session.api.get('/api/geo/config');
      final tpl =
          (cfg['tiles'] is Map) ? (cfg['tiles'] as Map)['template'] : null;
      if (!mounted) return;
      setState(() {
        if (tpl is String && tpl.isNotEmpty) _tiles = tpl;
        _mapFailed = false;
      });
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('Map service is available again.')));
      }
    } catch (_) {
      if (!mounted) return;
      setState(() => _mapFailed = true);
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
          content: Text('Map is still unavailable — proceed with the PIN fallback.')));
    }
  }

  String _withPin(String addr, String pin) {
    final a = addr.trim();
    final p = pin.trim();
    if (p.isEmpty) return a;
    final tagged = '$a — PIN $p';
    return tagged.length > 300 ? tagged.substring(0, 300) : tagged;
  }

  Future<void> _pickOnMap(bool pickup) async {
    final curLat = double.tryParse(
            (pickup ? _pickupLat : _dropLat).text.trim()) ??
        22.7196;
    final curLng = double.tryParse(
            (pickup ? _pickupLng : _dropLng).text.trim()) ??
        75.8577;
    final r = await Navigator.of(context).push<Map<String, double>>(
      MaterialPageRoute(
          builder: (_) => MapPickerScreen(
              initialLat: curLat,
              initialLng: curLng,
              title: pickup ? 'Pickup on map' : 'Drop on map',
              tileTemplate: _tiles)),
    );
    if (r != null && mounted) {
      setState(() {
        if (pickup) {
          _pickupLat.text = '${r['lat']}';
          _pickupLng.text = '${r['lng']}';
          // Map se confirm kiya — current address text isi pin ke saath.
          _pickPicked = _pickupAddr.text.trim();
          _pickSug = [];
        } else {
          _dropLat.text = '${r['lat']}';
          _dropLng.text = '${r['lng']}';
          _dropPicked = _dropAddr.text.trim();
          _dropSug = [];
        }
        _quote = null;
      });
    }
  }

  /// Address edit hua par coords purane suggestion ke hain → stale warning.
  bool get _pickStale =>
      _pickPicked != null && _pickupAddr.text.trim() != _pickPicked;
  bool get _dropStale =>
      _dropPicked != null && _dropAddr.text.trim() != _dropPicked;

  void _storeChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    AnnouncementStore.instance.removeListener(_storeChanged);
    _deb?.cancel();
    _pickupAddr.dispose();
    _pickupLat.dispose();
    _pickupLng.dispose();
    _dropAddr.dispose();
    _dropLat.dispose();
    _dropLng.dispose();
    _item.dispose();
    _customName.dispose();
    _pickupPin.dispose();
    _dropPin.dispose();
    _weight.dispose();
    super.dispose();
  }

  int get _totalItems {
    var t = 0;
    for (final v in _items.values) {
      t += v;
    }
    for (final c in _custom) {
      t += c.qty;
    }
    return t;
  }

  /// Catalog + custom + optional notes -> backend item_description (<=500).
  String _buildItemDescription() {
    final parts = <String>[];
    for (final n in kCatalog) {
      final q = _items[n] ?? 0;
      if (q > 0) parts.add('${q}x $n');
    }
    for (final c in _custom) {
      if (c.qty > 0 && c.name.trim().isNotEmpty) {
        parts.add('${c.qty}x ${c.name.trim()}');
      }
    }
    var base = parts.join(', ');
    final notes = _item.text.trim();
    if (notes.isNotEmpty) {
      base = base.isEmpty ? notes : '$base | Notes: $notes';
    }
    return base;
  }

  double? _parseLat(String v) {
    final d = double.tryParse(v.trim());
    if (d == null || d < -90 || d > 90) return null;
    return d;
  }

  double? _parseLng(String v) {
    final d = double.tryParse(v.trim());
    if (d == null || d < -180 || d > 180) return null;
    return d;
  }

  /// Weight 0..5000 kg (backend zod goods_weight_kg parity). Empty = 0.
  double? _parseWeightKg() {
    final raw = _weight.text.trim();
    if (raw.isEmpty) return 0;
    final d = double.tryParse(raw);
    if (d == null || d < 0 || d > 5000) return null;
    return d;
  }

  /// Item count sent to the server = what the picker actually shows,
  /// clamped to the backend's 1..100 window. Never 0 (backend min is 1).
  int _itemCountForApi() {
    final n = _totalItems;
    if (n < 1) return 1;
    return n > 100 ? 100 : n;
  }

  /// Straight-line distance (haversine). Server road-distance (~1.3x)
  /// use karta hai — ye sirf early warning ke liye hai.
  static double _haversineKm(
      double lat1, double lng1, double lat2, double lng2) {
    const r = 6371.0;
    const rad = pi / 180.0;
    final dLat = (lat2 - lat1) * rad;
    final dLng = (lng2 - lng1) * rad;
    final a = sin(dLat / 2) * sin(dLat / 2) +
        cos(lat1 * rad) * cos(lat2 * rad) * sin(dLng / 2) * sin(dLng / 2);
    return r * 2 * asin(sqrt(a.clamp(0.0, 1.0)));
  }

  /// Pickup–drop straight distance, ya null jab coords invalid hon.
  double? _distanceKm() {
    final plat = _parseLat(_pickupLat.text);
    final plng = _parseLng(_pickupLng.text);
    final dlat = _parseLat(_dropLat.text);
    final dlng = _parseLng(_dropLng.text);
    if (plat == null || plng == null || dlat == null || dlng == null) {
      return null;
    }
    return _haversineKm(plat, plng, dlat, dlng);
  }

  String? _validate() {
    if (_pickupAddr.text.trim().length < 3) {
      return 'Pickup address must be at least 3 characters.';
    }
    if (_pickupAddr.text.trim().length > 300) {
      return 'Pickup address must be no more than 300 characters.';
    }
    if (_parseLat(_pickupLat.text) == null) {
      return 'Pickup lat must be a number between -90 and 90 (choose a suggestion or enter it manually).';
    }
    if (_parseLng(_pickupLng.text) == null) {
      return 'Pickup lng must be a number between -180 and 180.';
    }
    if (_dropAddr.text.trim().length < 3) {
      return 'Drop address must be at least 3 characters.';
    }
    if (_dropAddr.text.trim().length > 300) {
      return 'Drop address must be no more than 300 characters.';
    }
    if (_pinMode) {
      if (!CreateBookingScreen.kPinRe.hasMatch(_pickupPin.text.trim())) {
        return 'Pickup PIN is invalid — enter a 6-digit Indian PIN (starting with 1-9).';
      }
      if (!CreateBookingScreen.kPinRe.hasMatch(_dropPin.text.trim())) {
        return 'Drop PIN is invalid — enter a 6-digit Indian PIN (starting with 1-9).';
      }
    }
    if (_parseLat(_dropLat.text) == null) return 'Drop lat must be a number between -90 and 90.';
    if (_parseLng(_dropLng.text) == null) return 'Drop lng must be a number between -180 and 180.';
    final dist = _distanceKm();
    if (dist != null && dist < 0.05) {
      return 'Pickup and drop are at the same spot — move one of the pins a little farther apart.';
    }
    if (dist != null && dist * 1.3 > 500) {
      return 'Straight-line pickup–drop distance is ~${dist.toStringAsFixed(0)} km (even more by road) — 500km single-city limit exceeded. Check that both pins are in the same city (see them on the map).';
    }
    if (!['pickup', 'mini_truck', 'mini_tractor'].contains(_vehicle)) {
      return 'Vehicle must be pickup, mini_truck or mini_tractor.';
    }
    if (!['chhota', 'bada'].contains(_size)) {
      return 'Vehicle size must be Small or Big.';
    }
    if (_parseWeightKg() == null) {
      return 'Approx weight must be a number between 0 and 5000 kg.';
    }
    final desc = _buildItemDescription();
    if (_totalItems < 1) {
      return 'Add at least one item (e.g. 1 Bed, 2 Boxes) — Items to Shift is mandatory.';
    }
    if (_totalItems > 100) {
      return 'Item count is capped at 100 — remove some items or use notes for the rest.';
    }
    if (desc.length < 3) {
      return 'Add at least one item — with a quantity.';
    }
    if (desc.length > 500) {
      return 'Item details must be no more than 500 characters (items + notes combined).';
    }
    if (_date != null) {
      final now = DateTime.now().subtract(const Duration(minutes: 1));
      var sched = DateTime(_date!.year, _date!.month, _date!.day);
      if (_time != null) {
        sched = DateTime(_date!.year, _date!.month, _date!.day, _time!.hour,
            _time!.minute);
      }
      if (sched.isBefore(now)) return 'The date must be in the future (not a past date).';
    }
    return null;
  }

  DateTime? _scheduledAt() {
    if (_date == null) return null;
    if (_time == null) {
      // Date-only: noon bhejo (midnight UTC-shift me past ho sakta hai —
      // same-day midnight + IST->UTC shift = kal ka past -> backend 400).
      return DateTime(_date!.year, _date!.month, _date!.day, 12);
    }
    return DateTime(
        _date!.year, _date!.month, _date!.day, _time!.hour, _time!.minute);
  }

  Future<void> _suggest(String text, bool pickup) async {
    _deb?.cancel();
    if (text.trim().length < 3) {
      setState(() {
        if (pickup) {
          _pickSug = [];
        } else {
          _dropSug = [];
        }
      });
      return;
    }
    _deb = Timer(const Duration(milliseconds: 500), () async {
      try {
        final r = await _geo.autocomplete(text.trim(), limit: 5);
        if (!mounted) return;
        setState(() {
          if (pickup) {
            _pickSug = r;
          } else {
            _dropSug = r;
          }
        });
      } catch (_) {
        // quota/offline — manual lat/lng se kaam chalega.
      }
    });
  }

  Future<void> _estimate() async {
    final v = _validate();
    if (v != null) {
      setState(() {
        _fieldError = v;
        _error = null;
      });
      return;
    }
    setState(() {
      _estimating = true;
      _fieldError = null;
      _error = null;
    });
    try {
      final q = await _api.estimate(
        pickupLat: _parseLat(_pickupLat.text)!,
        pickupLng: _parseLng(_pickupLng.text)!,
        dropLat: _parseLat(_dropLat.text)!,
        dropLng: _parseLng(_dropLng.text)!,
        vehicleType: _vehicle,
        helperNeeded: _helper,
        vehicleSizeTier: _size,
        goodsWeightKg: _parseWeightKg() ?? 0,
        itemCount: _itemCountForApi(),
        hasBulkyItem: _bulky,
      );
      if (!mounted) return;
      setState(() {
        _quote = q;
        _estimating = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _estimating = false;
        _error = _friendly(e);
      });
    }
  }

  /// Idempotency-Key = FNV-1a(payload + session-nonce), hex, 'flt-' prefix.
  /// Same form + same values → same key (replay-safe); any change → new key.
  /// Must include EVERY field the backend hashes (vehicle_size_tier,
  /// goods_weight_kg, item count, has_bulky_item) — otherwise editing only
  /// those and re-confirming after a timeout dead-ends in a 422 the user
  /// cannot clear.
  String _idemKey() {
    final parts = <String>[
      _idemSession,
      _pinMode
          ? _withPin(_pickupAddr.text, _pickupPin.text)
          : _pickupAddr.text.trim(),
      _parseLat(_pickupLat.text)!.toString(),
      _parseLng(_pickupLng.text)!.toString(),
      _pinMode ? _withPin(_dropAddr.text, _dropPin.text) : _dropAddr.text.trim(),
      _parseLat(_dropLat.text)!.toString(),
      _parseLng(_dropLng.text)!.toString(),
      _vehicle,
      _size,
      _parseWeightKg()?.toString() ?? '0',
      _totalItems.toString(),
      _bulky.toString(),
      _helper.toString(),
      _pay,
      _buildItemDescription(),
      _scheduledAt()?.toUtc().toIso8601String() ?? '',
    ].join('|');
    // Web-safe (no 64-bit int literals/overflow); same output on all platforms.
    return 'flt-${stableHash64Hex(parts)}';
  }

  Future<void> _confirm() async {
    final v = _validate();
    if (v != null) {
      setState(() {
        _fieldError = v;
        _error = null;
      });
      return;
    }
    if (_quote == null) {
      setState(() => _fieldError =
          'Tap Get Estimate first — check the fare, then confirm.');
      return;
    }
    setState(() {
      _booking = true;
      _error = null;
    });
    try {
      // Idempotency-Key bhejte hain: double-tap/network-retry par backend
      // same booking replay karta hai (duplicate create nahi). Key
      // payload+session se derived hai (_idemKey).
      final b = await _api.create(
        pickupAddress: _pinMode
            ? _withPin(_pickupAddr.text, _pickupPin.text)
            : _pickupAddr.text.trim(),
        pickupLat: _parseLat(_pickupLat.text)!,
        pickupLng: _parseLng(_pickupLng.text)!,
        dropAddress: _pinMode
            ? _withPin(_dropAddr.text, _dropPin.text)
            : _dropAddr.text.trim(),
        dropLat: _parseLat(_dropLat.text)!,
        dropLng: _parseLng(_dropLng.text)!,
        vehicleType: _vehicle,
        helperNeeded: _helper,
        paymentMethod: _pay,
        itemDescription: _buildItemDescription(),
        scheduledTime: _scheduledAt(),
        idempotencyKey: _idemKey(),
        vehicleSizeTier: _size,
        goodsWeightKg: _parseWeightKg() ?? 0,
        itemCount: _itemCountForApi(),
        hasBulkyItem: _bulky,
      );
      if (!mounted) return;
      setState(() => _booking = false);
      // Booking ban gayi — form reset + nonce rotate, warna user agar SAME
      // details se ek aur (genuinely naya) trip kare to payload same rehta
      // aur backend purani booking replay kar deta (chup-chaap). Reset
      // neeche wale screen par hota hai, isliye back aane par fresh form
      // dikhega.
      setState(_resetForm);
      Navigator.of(context).push(
        MaterialPageRoute(
            builder: (_) => BookingDetailScreen(
                session: widget.session,
                settings: widget.settings,
                bookingId: b.id)),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _booking = false;
        _error = _friendly(e);
      });
    }
  }

  /// Fresh form after a successful booking, so the NEXT trip is a new
  /// intent: cleared addresses/items/date, and a NEW idempotency nonce.
  /// Keeps the default Indore pin coords (no geocode needed to re-quote).
  void _resetForm() {
    _pickupAddr.clear();
    _dropAddr.clear();
    _pickupLat.text = '22.7196';
    _pickupLng.text = '75.8577';
    _dropLat.text = '22.7296';
    _dropLng.text = '75.8677';
    _pickupPin.clear();
    _dropPin.clear();
    _item.clear();
    _customName.clear();
    _weight.text = '0';
    setState(() {
      _pinMode = false;
      _items.updateAll((_, _) => 0);
      _custom.clear();
      _date = null;
      _time = null;
      _vehicle = 'pickup';
      _pay = 'upi';
      _helper = false;
      _size = 'chhota';
      _bulky = false;
      _pickPicked = null;
      _dropPicked = null;
      _pickSug = [];
      _dropSug = [];
      _quote = null;
      _fieldError = null;
      _error = null;
      _idemSession = _freshIdemNonce();
    });
  }

  static String _friendly(Object e) {
    if (e is ApiException) {
      switch (e.code) {
        case 'validation_failed':
          return 'Check the details (address 3+, lat/lng range, vehicle, future date). Try removing the date too.';
        case 'distance_too_far':
          return 'Distance is over 500km — verify on the map/suggestion that both pins are in the same city. (The straight-line distance is shown on screen.)';
        case 'invalid_route':
          return 'Pickup and drop are too close together — move one of the pins farther apart and try again.';
        case 'unsupported_payment_method':
          return 'Only UPI/Cash allowed (no online gateway available).';
        case 'too_many_attempts':
        case 'http_429':
          return 'Rate limit — wait a short while (≈15 min) and try again; if the server has restarted it will work immediately.';
        case 'invalid_token':
        case 'missing_token':
          return 'Your session has expired — please log in again.';
        case 'api_base_url_missing':
          return apiBaseUrlMissingMessage();
        case 'idempotency_conflict':
          return 'A booking from this form has already been processed — change the details and confirm again.';
        case 'maintenance_active':
          final m = e.message;
          return (m != null && m.isNotEmpty)
              ? 'Bookings are paused — $m'
              : 'Maintenance in progress — bookings will resume shortly. Check the banner.';
        case 'server_error':
          return 'Server error — the booking was not saved. Check My Bookings (it sometimes gets created), try again without the date, or the backend needs an update (production is outdated).';
        default:
          return unknownErrorMessage(e.code, fallback: 'Booking failed. Try again.');
      }
    }
    return 'Unable to connect to the server. Check your network and the server.';
  }

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: widget.settings,
      title: 'Book a Vehicle',
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (_fieldError != null)
            Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                    color: Colors.red.shade50,
                    borderRadius: BorderRadius.circular(10)),
                child: Text(_fieldError!,
                    style: const TextStyle(color: Colors.red))),
          if (_error != null)
            Container(
                margin: const EdgeInsets.only(top: 8),
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                    color: Colors.red.shade50,
                    borderRadius: BorderRadius.circular(10)),
                child: Text(_error!,
                    style: const TextStyle(color: Colors.red))),
          const SizedBox(height: 8),
          if (_mapFailed && !_pinMode)
            Card(
              color: Colors.amber.shade50,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('Map trouble?',
                        style: TextStyle(fontWeight: FontWeight.w800)),
                    const Text(
                        'The map / suggestions may be unavailable. Proceed with the PIN fallback — your details will remain safe.',
                        style: TextStyle(fontSize: 12)),
                    const SizedBox(height: 8),
                    Row(children: [
                      Expanded(
                        child: ElevatedButton(
                          onPressed: () =>
                              setState(() => _pinMode = true),
                          child: const Text('Book Using PIN Code'),
                        ),
                      ),
                      const SizedBox(width: 8),
                      OutlinedButton(
                        onPressed: _retryMap,
                        child: const Text('Retry map'),
                      ),
                    ]),
                  ],
                ),
              ),
            ),
          if (!_pinMode)
            OutlinedButton.icon(
              icon: const Icon(Icons.pin_drop, size: 16),
              label: const Text('Book Using PIN Code (map unavailable?)'),
              onPressed: () => setState(() => _pinMode = true),
            ),
          if (_pinMode)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('PIN Code fallback',
                        style: TextStyle(fontWeight: FontWeight.w800)),
                    const Text(
                        'Enter 6-digit Indian PINs. Type the city/district/state in the address manually — no auto-fill. The fare comes only from the backend estimate.',
                        style:
                            TextStyle(fontSize: 12, color: Colors.grey)),
                    const SizedBox(height: 8),
                    Row(children: [
                      Expanded(
                        child: TextField(
                          controller: _pickupPin,
                          keyboardType: TextInputType.number,
                          maxLength: 6,
                          inputFormatters: [
                            FilteringTextInputFormatter.allow(
                                RegExp(r'[0-9]'))
                          ],
                          decoration: const InputDecoration(
                              labelText: 'Pickup PIN *',
                              hintText: 'e.g. 452001',
                              border: OutlineInputBorder(),
                              counterText: ''),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: TextField(
                          controller: _dropPin,
                          keyboardType: TextInputType.number,
                          maxLength: 6,
                          inputFormatters: [
                            FilteringTextInputFormatter.allow(
                                RegExp(r'[0-9]'))
                          ],
                          decoration: const InputDecoration(
                              labelText: 'Drop PIN *',
                              hintText: 'e.g. 452002',
                              border: OutlineInputBorder(),
                              counterText: ''),
                        ),
                      ),
                    ]),
                    const SizedBox(height: 8),
                    Row(children: [
                      TextButton(
                        onPressed: () =>
                            setState(() => _pinMode = false),
                        child: const Text('Back to map'),
                      ),
                      const Spacer(),
                      OutlinedButton(
                        onPressed: _retryMap,
                        child: const Text('Retry map'),
                      ),
                    ]),
                  ],
                ),
              ),
            ),
          TextField(
            controller: _pickupAddr,
            decoration: const InputDecoration(
                labelText: 'Pickup address *',
                hintText: 'Example: 12 MG Road, Indore',
                border: OutlineInputBorder()),
            onChanged: (v) {
              if (_pickPicked != null && v.trim() != _pickPicked) {
                setState(() => _pickPicked = null);
              }
              _suggest(v, true);
            },
          ),
          if (_pickStale)
            const Padding(
              padding: EdgeInsets.only(top: 4),
              child: Text(
                  '⚠️ Address changed — choose from the suggestion again or check the pin on the map.',
                  style: TextStyle(color: Colors.orange, fontSize: 12)),
            ),
          if (_pickSug.isNotEmpty)
            ..._pickSug.map((p) => ListTile(
                  dense: true,
                  leading: const Icon(Icons.location_on,
                      size: 20, color: Colors.grey),
                  title: Text(p.formatted,
                      style: const TextStyle(fontSize: 13)),
                  subtitle: Text(
                      '${p.lat.toStringAsFixed(4)}, ${p.lng.toStringAsFixed(4)}',
                      style: const TextStyle(
                          fontSize: 11, color: Colors.grey)),
                  onTap: () {
                    _pickupAddr.text = p.formatted;
                    _pickupLat.text = '${p.lat}';
                    _pickupLng.text = '${p.lng}';
                    setState(() {
                      _pickPicked = p.formatted;
                      _pickSug = [];
                      _quote = null;
                    });
                  },
                )),
          const SizedBox(height: 8),
          Row(children: [
            Expanded(
                child: TextField(
                    controller: _pickupLat,
                    keyboardType:
                        const TextInputType.numberWithOptions(decimal: true),
                    inputFormatters: [
                      FilteringTextInputFormatter.allow(RegExp(r'[-0-9.]'))
                    ],
                    decoration: const InputDecoration(
                        labelText: 'Pickup lat *',
                        border: OutlineInputBorder()))),
            const SizedBox(width: 8),
            Expanded(
                child: TextField(
                    controller: _pickupLng,
                    keyboardType:
                        const TextInputType.numberWithOptions(decimal: true),
                    inputFormatters: [
                      FilteringTextInputFormatter.allow(RegExp(r'[-0-9.]'))
                    ],
                    decoration: const InputDecoration(
                        labelText: 'Pickup lng *',
                        border: OutlineInputBorder()))),
          ]),
          OutlinedButton.icon(
            icon: const Icon(Icons.map, size: 16),
            label: const Text('Choose pickup on map'),
            onPressed: () => _pickOnMap(true),
          ),
          Builder(builder: (_) {
            final plat = _parseLat(_pickupLat.text);
            final plng = _parseLng(_pickupLng.text);
            if (plat == null || plng == null) {
              return const Text('📍 No location chosen yet.',
                  style: TextStyle(fontSize: 12, color: Colors.grey));
            }
            return Text(
                '📍 ${plat.toStringAsFixed(4)}, ${plng.toStringAsFixed(4)}',
                style:
                    const TextStyle(fontSize: 12, color: Colors.grey));
          }),
          const SizedBox(height: 12),
          TextField(
            controller: _dropAddr,
            decoration: const InputDecoration(
                labelText: 'Drop address *',
                hintText: 'Example: 45 AB Road, Indore',
                border: OutlineInputBorder()),
            onChanged: (v) {
              if (_dropPicked != null && v.trim() != _dropPicked) {
                setState(() => _dropPicked = null);
              }
              _suggest(v, false);
            },
          ),
          if (_dropStale)
            const Padding(
              padding: EdgeInsets.only(top: 4),
              child: Text(
                  '⚠️ Address changed — choose from the suggestion again or check the pin on the map.',
                  style: TextStyle(color: Colors.orange, fontSize: 12)),
            ),
          if (_dropSug.isNotEmpty)
            ..._dropSug.map((p) => ListTile(
                  dense: true,
                  leading: const Icon(Icons.location_on,
                      size: 20, color: Colors.grey),
                  title: Text(p.formatted,
                      style: const TextStyle(fontSize: 13)),
                  subtitle: Text(
                      '${p.lat.toStringAsFixed(4)}, ${p.lng.toStringAsFixed(4)}',
                      style: const TextStyle(
                          fontSize: 11, color: Colors.grey)),
                  onTap: () {
                    _dropAddr.text = p.formatted;
                    _dropLat.text = '${p.lat}';
                    _dropLng.text = '${p.lng}';
                    setState(() {
                      _dropPicked = p.formatted;
                      _dropSug = [];
                      _quote = null;
                    });
                  },
                )),
          const SizedBox(height: 8),
          Row(children: [
            Expanded(
                child: TextField(
                    controller: _dropLat,
                    keyboardType:
                        const TextInputType.numberWithOptions(decimal: true),
                    inputFormatters: [
                      FilteringTextInputFormatter.allow(RegExp(r'[-0-9.]'))
                    ],
                    decoration: const InputDecoration(
                        labelText: 'Drop lat *',
                        border: OutlineInputBorder()))),
            const SizedBox(width: 8),
            Expanded(
                child: TextField(
                    controller: _dropLng,
                    keyboardType:
                        const TextInputType.numberWithOptions(decimal: true),
                    inputFormatters: [
                      FilteringTextInputFormatter.allow(RegExp(r'[-0-9.]'))
                    ],
                    decoration: const InputDecoration(
                        labelText: 'Drop lng *',
                        border: OutlineInputBorder()))),
          ]),
          OutlinedButton.icon(
            icon: const Icon(Icons.map, size: 16),
            label: const Text('Choose drop on map'),
            onPressed: () => _pickOnMap(false),
          ),
          Builder(builder: (_) {
            final dlat = _parseLat(_dropLat.text);
            final dlng = _parseLng(_dropLng.text);
            if (dlat == null || dlng == null) {
              return const Text('📍 No location chosen yet.',
                  style: TextStyle(fontSize: 12, color: Colors.grey));
            }
            return Text(
                '📍 ${dlat.toStringAsFixed(4)}, ${dlng.toStringAsFixed(4)}',
                style:
                    const TextStyle(fontSize: 12, color: Colors.grey));
          }),
          Builder(builder: (_) {
            final dist = _distanceKm();
            if (dist == null) return const SizedBox.shrink();
            final road = dist * 1.3;
            final over = road > 500;
            return Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                  'Pickup–drop straight-line distance ~${dist.toStringAsFixed(0)} km (road ~${road.toStringAsFixed(0)} km)${over ? ' — 500km limit exceeded!' : ''}',
                  style: TextStyle(
                      fontSize: 12,
                      color: over ? Colors.red : Colors.green,
                      fontWeight:
                          over ? FontWeight.w700 : FontWeight.w400)),
            );
          }),
          const SizedBox(height: 12),
          Row(children: [
            Expanded(
                child: OutlinedButton(
                    onPressed: () async {
                      final d = await showDatePicker(
                          context: context,
                          firstDate: DateTime.now(),
                          lastDate: DateTime.now()
                              .add(const Duration(days: 30)),
                          initialDate: _date ?? DateTime.now());
                      if (d != null && mounted) {
                        setState(() => _date = d);
                      }
                    },
                    child: Text(_date == null
                        ? 'Date (optional)'
                        : '${_date!.day}/${_date!.month}/${_date!.year}'))),
            const SizedBox(width: 8),
            Expanded(
                child: OutlinedButton(
                    onPressed: () async {
                      final t = await showTimePicker(
                          context: context, initialTime: TimeOfDay.now());
                      if (t != null && mounted) {
                        setState(() => _time = t);
                      }
                    },
                    child: Text(_time == null
                        ? 'Time (optional)'
                        : _time!.format(context)))),
          ]),
          const SizedBox(height: 12),
          DropdownButtonFormField<String>(
            initialValue: _vehicle,
            decoration: const InputDecoration(
                labelText: 'Vehicle *', border: OutlineInputBorder()),
            items: const [
              DropdownMenuItem(
                  value: 'pickup', child: Text('Pickup — small items')),
              DropdownMenuItem(
                  value: 'mini_truck',
                  child: Text('Mini Truck — household')),
              DropdownMenuItem(
                  value: 'mini_tractor',
                  child: Text('Mini Tractor — heavy')),
            ],
            onChanged: (v) => setState(() {
              _vehicle = v ?? 'pickup';
              _quote = null;
            }),
          ),
          const SizedBox(height: 12),
          // Pricing v2 (website parity — create-booking.html #sizeTier /
          // #weightKg / #bulkyChk). Inke bina backend chhota/0/1/false
          // default le leta tha = size/weight/bulky/items charge kabhi
          // lagta hi nahi tha.
          Row(children: [
            Expanded(
              child: DropdownButtonFormField<String>(
                initialValue: _size,
                decoration: const InputDecoration(
                    labelText: 'Vehicle size *', border: OutlineInputBorder()),
                items: const [
                  DropdownMenuItem(
                      value: 'chhota', child: Text('Small (chhota)')),
                  DropdownMenuItem(value: 'bada', child: Text('Big (bada)')),
                ],
                onChanged: (v) => setState(() {
                  _size = v ?? 'chhota';
                  _quote = null;
                }),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: TextField(
                controller: _weight,
                keyboardType:
                    const TextInputType.numberWithOptions(decimal: true),
                decoration: const InputDecoration(
                    labelText: 'Approx weight (kg)',
                    hintText: '0',
                    border: OutlineInputBorder()),
                onChanged: (_) => setState(() => _quote = null),
              ),
            ),
          ]),
          CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              title: const Text('Has heavy/bulky items (+₹100)'),
              value: _bulky,
              onChanged: (v) => setState(() {
                    _bulky = v ?? false;
                    _quote = null;
                  })),
          RadioGroup<String>(
            groupValue: _pay,
            onChanged: (v) => setState(() => _pay = v ?? 'upi'),
            child: Row(children: [
              Expanded(
                  child: RadioListTile<String>(
                      title: const Text('UPI'), value: 'upi')),
              Expanded(
                  child: RadioListTile<String>(
                      title: const Text('Cash'), value: 'cash')),
            ]),
          ),
          CheckboxListTile(
              title: const Text('Helper needed (+charge)'),
              value: _helper,
              onChanged: (v) => setState(() {
                    _helper = v ?? false;
                    _quote = null;
                  })),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Items to Shift *',
                      style: TextStyle(fontWeight: FontWeight.w800)),
                  const SizedBox(height: 4),
                  const Text(
                      'Choose at least one item + quantity — it will be saved with the booking.',
                      style: TextStyle(fontSize: 12, color: Colors.grey)),
                  const SizedBox(height: 8),
                  for (final n in kCatalog)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 2),
                      child: Row(
                        children: [
                          Expanded(child: Text(n)),
                          IconButton(
                            icon: const Icon(Icons.remove_circle_outline),
                            onPressed: () => setState(() {
                              final v = (_items[n] ?? 0) - 1;
                              _items[n] = v < 0 ? 0 : v;
                              _quote = null;
                            }),
                          ),
                          Text('${_items[n] ?? 0}',
                              style: const TextStyle(
                                  fontWeight: FontWeight.w800)),
                          IconButton(
                            icon: const Icon(Icons.add_circle_outline),
                            onPressed: () => setState(() {
                              final v = (_items[n] ?? 0) + 1;
                              _items[n] = v > 20 ? 20 : v;
                              _quote = null;
                            }),
                          ),
                        ],
                      ),
                    ),
                  const Divider(),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _customName,
                          maxLength: 40,
                          decoration: const InputDecoration(
                              labelText: 'Custom item (e.g. Plants, TV)',
                              border: OutlineInputBorder()),
                        ),
                      ),
                      const SizedBox(width: 8),
                      ElevatedButton(
                        onPressed: () {
                          final v =
                              _customName.text.trim().substring(
                                  0,
                                  _customName.text.trim().length > 40
                                      ? 40
                                      : _customName.text.trim().length);
                          if (v.length < 2) {
                            setState(() => _fieldError =
                                'The custom item name must be at least 2 characters.');
                            return;
                          }
                          setState(() {
                            _custom.add((name: v, qty: 1));
                            _customName.clear();
                            _fieldError = null;
                            _quote = null;
                          });
                        },
                        child: const Text('+ Add'),
                      ),
                    ],
                  ),
                  for (var i = 0; i < _custom.length; i++)
                    Chip(
                      label: Text(
                          '${_custom[i].qty}x ${_custom[i].name}'),
                      deleteIcon: const Icon(Icons.close, size: 16),
                      onDeleted: () => setState(() {
                        _custom.removeAt(i);
                        _quote = null;
                      }),
                    ),
                  const SizedBox(height: 4),
                  Text(
                    _totalItems == 0
                        ? '0 items — add at least one.'
                        : '$_totalItems item${_totalItems == 1 ? '' : 's'} selected.',
                    style: TextStyle(
                        fontSize: 12,
                        color: _totalItems == 0
                            ? Colors.red
                            : Colors.green,
                        fontWeight: FontWeight.w600),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _item,
                    maxLength: 200,
                    maxLines: 2,
                    decoration: const InputDecoration(
                        labelText: 'Additional notes (optional)',
                        hintText: '2nd floor, lift available',
                        border: OutlineInputBorder()),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          if (AnnouncementStore.instance.maintenanceBlocked)
            Card(
              color: Colors.deepOrange.shade50,
              margin: const EdgeInsets.only(bottom: 10),
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Row(
                  children: [
                    const Icon(Icons.build, color: Colors.deepOrange, size: 20),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        AnnouncementStore.instance.maintenanceMessage,
                        style: const TextStyle(fontSize: 13),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          OutlinedButton(
            onPressed: _estimating || AnnouncementStore.instance.maintenanceBlocked
                ? null
                : _estimate,
            child: Text(_estimating ? 'Please wait…' : 'Get Estimate — See Fare'),
          ),
          if (_quote != null)
            Card(
              margin: const EdgeInsets.symmetric(vertical: 10),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(children: [
                  _fareRow('Distance', '${_quote!.distanceKm} km'),
                  _fareRow('Base', '₹${_quote!.baseFare.toStringAsFixed(0)}'),
                  _fareRow('Distance fare',
                      '₹${_quote!.distanceFare.toStringAsFixed(0)}'),
                  // Pricing v2 breakdown — create-booking.html fare card ki
                  // tarah, taaki user ko dikhe ki surcharge kahan se aaya.
                  _fareRow('Size charge',
                      '₹${_quote!.sizeCharge.toStringAsFixed(0)}'),
                  _fareRow('Weight charge',
                      '₹${_quote!.weightCharge.toStringAsFixed(0)}'),
                  _fareRow('Helper',
                      '₹${_quote!.helperCharge.toStringAsFixed(0)}'),
                  _fareRow('Bulky / Items',
                      '₹${_quote!.bulkyAndItemsCharge.toStringAsFixed(0)}'),
                  const Divider(),
                  _fareRow('Total', '₹${_quote!.total.toStringAsFixed(0)}',
                      bold: true),
                  Text(
                      'Range ₹${_quote!.min.toStringAsFixed(0)} – ₹${_quote!.max.toStringAsFixed(0)} (±10%)',
                      style: const TextStyle(
                          fontSize: 12, color: Colors.grey)),
                ]),
              ),
            ),
          const SizedBox(height: 8),
          ElevatedButton(
            onPressed: _booking || AnnouncementStore.instance.maintenanceBlocked
                ? null
                : _confirm,
            child: Text(_booking ? 'Please wait…' : 'Confirm Booking →'),
          ),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  Widget _fareRow(String k, String v, {bool bold = false}) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(
          children: [
            Text(k),
            const Spacer(),
            Text(v,
                style: TextStyle(
                    fontWeight: bold ? FontWeight.w800 : FontWeight.w600)),
          ],
        ),
      );
}

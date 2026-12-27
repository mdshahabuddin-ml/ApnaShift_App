import 'dart:async';
import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';
import '../api/api_client.dart';
import '../api/driver_api.dart';
import '../auth/driver_session.dart';
import '../models/booking.dart';
import '../services/foreground_location.dart';
import '../services/sse.dart';
import '../settings/app_settings.dart';
import '../widgets/app_scaffold.dart';
import 'legal_screen.dart';

/// Driver console — driver-dashboard.html parity (mobile tabs).
/// Jobs (available + accept/decline + due gate), Trips (active status
/// machine + 5s GPS share + history), Money (due/ledger/weekly/cash),
/// Account (verified badge + UPI save + logout).
class DriverHome extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const DriverHome({super.key, required this.session, required this.settings});

  @override
  State<DriverHome> createState() => _DriverHomeState();
}

class _DriverHomeState extends State<DriverHome> {
  int _tab = 0;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: IndexedStack(index: _tab, children: [
        _JobsTab(session: widget.session, settings: widget.settings),
        _TripsTab(session: widget.session, settings: widget.settings),
        _MoneyTab(session: widget.session, settings: widget.settings),
        _DriverAccountTab(
            session: widget.session, settings: widget.settings),
      ]),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tab,
        onDestinationSelected: (i) => setState(() => _tab = i),
        destinations: const [
          NavigationDestination(icon: Icon(Icons.work), label: 'Jobs'),
          NavigationDestination(
              icon: Icon(Icons.local_shipping), label: 'Trips'),
          NavigationDestination(
              icon: Icon(Icons.account_balance_wallet), label: 'Money'),
          NavigationDestination(
              icon: Icon(Icons.person), label: 'Account'),
        ],
      ),
    );
  }
}

String _friendly(Object e) {
  if (e is ApiException) {
    switch (e.code) {
      case 'commission_limit_exceeded':
        return 'Commission due limit exceeded — clear your dues first.';
      case 'already_accepted':
        return 'This trip was taken by someone else / was cancelled.';
      case 'already_declined':
        return 'Already declined.';
      case 'driver_unverified':
        return 'Application PENDING — the admin will verify it; no jobs until then.';
      case 'driver_inactive':
        return 'Account deactivated — contact support.';
      case 'invalid_transition':
        return 'This step is not allowed right now.';
      case 'tracking_not_active':
        return 'Tracking works only for accepted/arrived/in_transit.';
      case 'too_many_attempts':
        return 'Too many requests — wait a moment and try again.';
      case 'maintenance_active':
        final m = e.message;
        return (m != null && m.isNotEmpty)
            ? 'Maintenance in progress — $m'
            : 'Maintenance in progress — driver actions will resume shortly.';
      case 'not_delivered':
        return 'Only for a delivered trip.';
      case 'validation_failed':
        return 'Check the details.';
      case 'api_base_url_missing':
        return 'API URL is not set — run with flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000 (emulator) or http://<laptop-LAN-IP>:3000 (phone).';
      case 'delivery_otp_required':
        return 'The customer must share the 6-digit delivery code from their app.';
      case 'otp_invalid':
        return 'Incorrect delivery code. 5 attempts allowed.';
      case 'otp_expired':
        return 'Delivery code expired — the customer can refresh to get a new one.';
      case 'otp_locked':
        return 'Too many wrong codes — ask the customer to refresh their app for a fresh code.';
      default:
        return 'Failed (${e.code}). Try again.';
    }
  }
  return 'Unable to connect to the server.';
}

// ---------------- Jobs ----------------

class _JobsTab extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const _JobsTab({required this.session, required this.settings});

  @override
  State<_JobsTab> createState() => _JobsTabState();
}

class _JobsTabState extends State<_JobsTab> {
  late final DriverApi _api = widget.session.driver;
  List<Booking> _items = [];
  int _total = 0;
  Map<String, dynamic>? _due;
  Map<String, dynamic>? _week;
  String? _error;
  bool _loading = true;
  bool _busy = false;
  bool _live = false;
  StreamSubscription<SseEvent>? _sse;
  Timer? _fallback;

  @override
  void initState() {
    super.initState();
    widget.session.addListener(_onSessionChanged);
    _load();
    // Live new-booking feed (own vehicle type) + 30s poll fallback —
    // driver-dashboard.html SSE + fallback parity.
    _sse = openSse(widget.session.api, '/api/driver/bookings/stream')
        .listen((ev) {
      if (!mounted) return;
      if (ev.event == 'ready') {
        setState(() => _live = true);
      } else if (ev.event == 'new_booking') {
        _quietRefresh();
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
            content: Text('🔔 A new trip arrived — the list has been refreshed.')));
      }
    });
    _fallback =
        Timer.periodic(const Duration(seconds: 30), (_) => _quietRefresh());
  }

  @override
  void dispose() {
    widget.session.removeListener(_onSessionChanged);
    _sse?.cancel();
    _fallback?.cancel();
    super.dispose();
  }

  void _onSessionChanged() {
    if (!widget.session.loggedIn && mounted) {
      Navigator.of(context).popUntil((r) => r.isFirst);
    }
  }

  /// Bina spinner flash ke list refresh (SSE/poll driven).
  Future<void> _quietRefresh() async {
    if (!mounted || _loading) return;
    try {
      final avail = await _api.available(limit: 20);
      if (!mounted) return;
      setState(() {
        _items = avail.items;
        _total = avail.total;
      });
    } catch (_) {
      // fallback chup-chaap fail — manual refresh ab bhi hai.
    }
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final avail = await _api.available(limit: 20);
      Map<String, dynamic>? due;
      Map<String, dynamic>? week;
      try {
        due = await _api.commissionDue();
      } catch (_) {}
      try {
        week = await _api.weeklyEarnings();
      } catch (_) {}
      if (!mounted) return;
      setState(() {
        _items = avail.items;
        _total = avail.total;
        _due = due;
        _week = week;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = _friendly(e);
        _loading = false;
      });
    }
  }

  Future<void> _accept(Booking b) async {
    setState(() => _busy = true);
    try {
      await _api.accept(b.id);
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Trip accepted — check the Trips tab.')));
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_friendly(e))));
    }
  }

  Future<void> _decline(Booking b) async {
    setState(() => _busy = true);
    try {
      await _api.decline(b.id);
      if (!mounted) return;
      setState(() => _busy = false);
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_friendly(e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: widget.settings,
      title: 'Jobs ($_total)${_live ? ' • live' : ''}',
      actions: [
        IconButton(
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh),
            onPressed: _load),
      ],
      body: RefreshIndicator(
        onRefresh: _load,
        child: _loading
            ? const Center(child: CircularProgressIndicator())
            : _error != null
                ? ListView(children: [
                    Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text(_error!,
                            style: const TextStyle(color: Colors.red)))
                  ])
                : ListView(
                    padding: const EdgeInsets.all(12),
                    children: [
                      if (_due != null)
                        Card(
                          child: ListTile(
                            title: Text(
                                'Due ₹${_due!['outstanding_rs'] ?? '—'} / limit ₹${_due!['limit_rs'] ?? '—'}',
                                style: const TextStyle(
                                    fontWeight: FontWeight.w800)),
                            subtitle: Text(
                                'Commission ₹${_due!['commission_rs'] ?? '—'} • Settled ₹${_due!['settled_rs'] ?? '—'}'),
                          ),
                        ),
                      if (_week != null)
                        Card(
                          child: ListTile(
                            title: const Text('7-Day Earnings',
                                style: TextStyle(
                                    fontWeight: FontWeight.w800)),
                            trailing: Text(
                                '₹${_week!['earnings_rs'] ?? 0} / ${_week!['completed_count'] ?? 0} trips',
                                style: const TextStyle(
                                    fontWeight: FontWeight.w800)),
                          ),
                        ),
                      if (_items.isEmpty)
                        const Padding(
                            padding: EdgeInsets.all(24),
                            child: Text(
                                'No available trips — the list will refresh automatically when a new trip arrives (live). You can also pull to refresh.')),
                      ..._items.map((b) {
                        final est = b.estimate;
                        return Card(
                          child: Padding(
                            padding: const EdgeInsets.all(12),
                            child: Column(
                                crossAxisAlignment:
                                    CrossAxisAlignment.start,
                                children: [
                                  Text(
                                      '${b.vehicleType} • ₹${b.priceRs?.toStringAsFixed(0) ?? '—'}',
                                      style: const TextStyle(
                                          fontWeight: FontWeight.w800)),
                                  Text(
                                      '${b.pickupAddress ?? ''} → ${b.dropAddress ?? ''}'),
                                  if (est != null)
                                    Text(
                                        'Earning ₹${est['earning_rs'] ?? '—'} (comm ₹${est['commission_rs'] ?? '—'})',
                                        style: const TextStyle(
                                            fontSize: 12,
                                            color: Colors.grey)),
                                  Row(children: [
                                    ElevatedButton(
                                        onPressed: _busy
                                            ? null
                                            : () => _accept(b),
                                        child: const Text('Accept')),
                                    const SizedBox(width: 8),
                                    OutlinedButton(
                                        onPressed: _busy
                                            ? null
                                            : () => _decline(b),
                                        child: const Text('Decline')),
                                  ]),
                                ]),
                          ),
                        );
                      }),
                    ],
                  ),
      ),
    );
  }
}

// ---------------- Trips (active + history + GPS) ----------------

class _TripsTab extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const _TripsTab({required this.session, required this.settings});

  @override
  State<_TripsTab> createState() => _TripsTabState();
}

class _TripsTabState extends State<_TripsTab> {
  late final DriverApi _api = widget.session.driver;
  List<Booking> _items = [];
  int _total = 0;
  String? _error;
  bool _loading = true;
  bool _busy = false;
  bool _sharing = false;
  bool _shareStarting = false;
  Timer? _gps;
  String? _gpsMsg;
  String? _manualStopId;
  final _dispute = TextEditingController();

  Booking? get _active {
    for (final b in _items) {
      if (b.status == 'accepted' ||
          b.status == 'arrived' ||
          b.status == 'in_transit') {
        return b;
      }
    }
    return null;
  }

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _gps?.cancel();
    ForegroundLocation.stop();
    _dispute.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final h = await _api.history(limit: 20);
      if (!mounted) return;
      setState(() {
        _items = h.items;
        _total = h.total;
        _loading = false;
      });
      _syncSharing();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = _friendly(e);
        _loading = false;
      });
    }
  }

  /// Auto-start location share whenever an active trip exists (was: manual
  /// button only — customers frequently saw "No location yet"). A manual
  /// Stop is respected per booking until the trip changes.
  void _syncSharing() {
    final active = _active;
    if (active == null) {
      if (_sharing) _stopShare(silent: true);
      return;
    }
    if (!_sharing && _manualStopId != active.id) {
      _startShare(active);
    }
  }

  String? _nextStatus(Booking b) {
    if (b.status == 'accepted') return 'arrived';
    if (b.status == 'arrived') return 'in_transit';
    if (b.status == 'in_transit') return 'delivered';
    return null;
  }

  String _nextLabel(String? s) {
    if (s == 'arrived') return 'Arrived';
    if (s == 'in_transit') return 'Start trip';
    if (s == 'delivered') return 'Delivered';
    return '—';
  }

  Future<void> _advance(Booking b) async {
    final nx = _nextStatus(b);
    if (nx == null) return;

    // For 'delivered', require the customer's 6-digit delivery code.
    String? otp;
    if (nx == 'delivered') {
      final controller = TextEditingController();
      final confirmed = await showDialog<bool>(
        context: context,
        barrierDismissible: false,
        builder: (c) => AlertDialog(
          title: const Text('Enter Delivery Code'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('Enter the 6-digit code the customer sees in their app:'),
              const SizedBox(height: 12),
              TextField(
                controller: controller,
                keyboardType: TextInputType.number,
                maxLength: 6,
                decoration: const InputDecoration(
                  hintText: '123456',
                  border: OutlineInputBorder(),
                  counterText: '',
                ),
              ),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
            ElevatedButton(onPressed: () => Navigator.pop(c, true), child: const Text('Confirm')),
          ],
        ),
      );
      if (confirmed != true) {
        return; // user cancelled
      }
      otp = controller.text.trim();
      if (otp.length != 6 || int.tryParse(otp) == null) {
        if (!mounted) return; // widget gone while dialog was open
        ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('Please enter a valid 6-digit code.')));
        return;
      }
    }

    setState(() => _busy = true);
    try {
      final updated = await _api.advance(b.id, nx, otp: otp);
      if (!mounted) return;
      setState(() {
        _items = _items.map((e) => e.id == updated.id ? updated : e).toList();
        _busy = false;
      });
      if (nx == 'delivered') await _stopShare(silent: true);
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('Status: $nx')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_friendly(e))));
    }
  }

  Future<bool> _ensurePerm() async {
    final enabled = await Geolocator.isLocationServiceEnabled();
    if (!enabled) {
      setState(() => _gpsMsg = 'Location service is OFF — turn it on.');
      return false;
    }
    var perm = await Geolocator.checkPermission();
    if (perm == LocationPermission.denied) {
      perm = await Geolocator.requestPermission();
    }
    if (perm == LocationPermission.denied ||
        perm == LocationPermission.deniedForever) {
      setState(() =>
          _gpsMsg = 'Location permission denied — allow it in settings.');
      return false;
    }
    return true;
  }

  Future<void> _startShare(Booking b) async {
    if (_sharing || _shareStarting) return;
    _shareStarting = true;
    try {
      if (!await _ensurePerm()) return;
      // Foreground service keeps the process (and this timer) alive when the
      // driver backgrounds the app mid-trip (Android kills plain timers).
      await ForegroundLocation.start();
      if (!mounted) return;
      _manualStopId = null;
      setState(() {
        _sharing = true;
        _gpsMsg = 'Sharing… (5s)';
      });
      _gps?.cancel();
      _gps = Timer.periodic(const Duration(seconds: 5), (_) async {
        try {
          final pos = await Geolocator.getCurrentPosition(
              locationSettings:
                  const LocationSettings(accuracy: LocationAccuracy.high));
          await _api.postLocation(b.id,
              lat: pos.latitude,
              lng: pos.longitude,
              accuracyM: pos.accuracy,
              speedMps: pos.speed < 0 ? null : pos.speed,
              headingDeg: pos.heading < 0 ? null : pos.heading);
          if (!mounted) return;
          setState(() => _gpsMsg =
              'Shared ${pos.latitude.toStringAsFixed(5)}, ${pos.longitude.toStringAsFixed(5)} (±${pos.accuracy.toStringAsFixed(0)}m)');
        } catch (e) {
          // Trip ended/cancelled remotely — stop posting (was: kept firing
          // 409s and burning battery until the driver tapped Stop).
          if (e is ApiException &&
              (e.code == 'tracking_not_active' ||
                  e.status == 404 ||
                  e.status == 409)) {
            await _stopShare(silent: true);
            _load();
            return;
          }
          if (!mounted) return;
          setState(() => _gpsMsg = _friendly(e));
        }
      });
    } finally {
      _shareStarting = false;
    }
  }

  Future<void> _stopShare({bool silent = false}) async {
    _gps?.cancel();
    _gps = null;
    await ForegroundLocation.stop();
    if (!mounted) return;
    setState(() {
      _sharing = false;
      if (!silent) _gpsMsg = 'Stopped.';
    });
  }

  /// Manual Stop — respected for this booking until the trip changes.
  Future<void> _stopManual() async {
    _manualStopId = _active?.id;
    await _stopShare();
  }

  Future<void> _sendDispute(Booking b) async {
    final reason = _dispute.text.trim();
    if (reason.length < 3) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Reason must be at least 3 characters.')));
      return;
    }
    setState(() => _busy = true);
    try {
      final updated = await _api.dispute(b.id, reason);
      if (!mounted) return;
      setState(() {
        _items =
            _items.map((e) => e.id == updated.id ? updated : e).toList();
        _busy = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Issue reported.')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_friendly(e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    final active = _active;
    return AppScaffold(
      settings: widget.settings,
      title: 'Trips',
      actions: [
        IconButton(
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh),
            onPressed: _load),
      ],
      body: RefreshIndicator(
        onRefresh: _load,
        child: _loading
            ? const Center(child: CircularProgressIndicator())
            : _error != null
                ? ListView(children: [
                    Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text(_error!,
                            style: const TextStyle(color: Colors.red)))
                  ])
                : ListView(
                    padding: const EdgeInsets.all(12),
                    children: [
                      if (active != null) ...[
                        const Text('My Active Trip',
                            style: TextStyle(
                                fontWeight: FontWeight.w800,
                                fontSize: 16)),
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(12),
                            child: Column(
                                crossAxisAlignment:
                                    CrossAxisAlignment.start,
                                children: [
                                  Text(
                                      '${active.vehicleType} • ${active.status}',
                                      style: const TextStyle(
                                          fontWeight: FontWeight.w800)),
                                  Text(
                                      '${active.pickupAddress ?? ''} → ${active.dropAddress ?? ''}'),
                                  Text(
                                      '₹${active.priceRs?.toStringAsFixed(0) ?? '—'} (${active.paymentMethod})'),
                                  const SizedBox(height: 8),
                                  Wrap(spacing: 8, children: [
                                    ElevatedButton(
                                        onPressed: _busy
                                            ? null
                                            : () =>
                                                _advance(active),
                                        child: Text(_nextLabel(
                                            _nextStatus(active)))),
                                    if (!_sharing)
                                      OutlinedButton(
                                          onPressed: () =>
                                              _startShare(active),
                                          child: const Text(
                                              'Share location')),
                                    if (_sharing)
                                      OutlinedButton(
                                          onPressed: _stopManual,
                                          child: const Text('Stop')),
                                  ]),
                                  if (_gpsMsg != null)
                                    Text(_gpsMsg!,
                                        style: const TextStyle(
                                            fontSize: 12,
                                            color: Colors.grey)),
                                  TextField(
                                      controller: _dispute,
                                      maxLength: 500,
                                      decoration:
                                          const InputDecoration(
                                              hintText:
                                                  'Report issue (min 3)',
                                              border:
                                                  OutlineInputBorder())),
                                  OutlinedButton(
                                      onPressed: _busy
                                          ? null
                                          : () =>
                                              _sendDispute(active),
                                      child:
                                          const Text('Report Issue')),
                                ]),
                          ),
                        ),
                      ],
                      const SizedBox(height: 8),
                      Text('History (total $_total)',
                          style: const TextStyle(
                              fontWeight: FontWeight.w800, fontSize: 16)),
                      ..._items.map((b) => Card(
                            child: ListTile(
                              title: Text(
                                  '${b.vehicleType} • ${b.status}',
                                  style: const TextStyle(
                                      fontWeight: FontWeight.w700)),
                              subtitle: Text(
                                  '${b.pickupAddress ?? ''} → ${b.dropAddress ?? ''}\n₹${b.priceRs?.toStringAsFixed(0) ?? '—'}'),
                              isThreeLine: true,
                            ),
                          )),
                    ],
                  ),
      ),
    );
  }
}

// ---------------- Money ----------------

class _MoneyTab extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const _MoneyTab({required this.session, required this.settings});

  @override
  State<_MoneyTab> createState() => _MoneyTabState();
}

class _MoneyTabState extends State<_MoneyTab> {
  late final DriverApi _api = widget.session.driver;
  Map<String, dynamic>? _due;
  Map<String, dynamic>? _week;
  List<Map<String, dynamic>> _payments = [];
  List<Map<String, dynamic>> _settlements = [];
  String? _error;
  bool _loading = true;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final due = await _api.commissionDue();
      Map<String, dynamic>? week;
      try {
        week = await _api.weeklyEarnings();
      } catch (_) {}
      final ledger = await _api.ledger();
      if (!mounted) return;
      setState(() {
        _due = due;
        _week = week;
        _payments = ((ledger['payments'] ?? []) as List)
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _settlements = ((ledger['settlements'] ?? []) as List)
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = _friendly(e);
        _loading = false;
      });
    }
  }

  Future<void> _confirmCash(Map<String, dynamic> p) async {
    setState(() => _busy = true);
    try {
      await _api.confirmCash('${p['id']}');
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Cash received confirmed.')));
      await _load();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_friendly(e))));
    }
  }

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: widget.settings,
      title: 'Money',
      actions: [
        IconButton(
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh),
            onPressed: _load),
      ],
      body: RefreshIndicator(
        onRefresh: _load,
        child: _loading
            ? const Center(child: CircularProgressIndicator())
            : _error != null
                ? ListView(children: [
                    Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text(_error!,
                            style: const TextStyle(color: Colors.red)))
                  ])
                : ListView(
                    padding: const EdgeInsets.all(12),
                    children: [
                      if (_due != null)
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(14),
                            child: Column(
                                crossAxisAlignment:
                                    CrossAxisAlignment.start,
                                children: [
                                  const Text('Commission due',
                                      style: TextStyle(
                                          fontWeight:
                                              FontWeight.w800)),
                                  Text(
                                      'Outstanding ₹${_due!['outstanding_rs'] ?? '—'} / limit ₹${_due!['limit_rs'] ?? '—'}'),
                                  Text(
                                      'Commission ₹${_due!['commission_rs'] ?? '—'} • Settled ₹${_due!['settled_rs'] ?? '—'}'),
                                ]),
                          ),
                        ),
                      if (_week != null)
                        Card(
                          child: ListTile(
                            title: const Text('7-Day',
                                style: TextStyle(
                                    fontWeight: FontWeight.w800)),
                            trailing: Text(
                                '₹${_week!['earnings_rs'] ?? 0} / ${_week!['completed_count'] ?? 0}',
                                style: const TextStyle(
                                    fontWeight: FontWeight.w800)),
                          ),
                        ),
                      const Text('Payments (50)',
                          style: TextStyle(
                              fontWeight: FontWeight.w800)),
                      ..._payments.map((p) => Card(
                            child: ListTile(
                              title: Text(
                                  '₹${p['gross_rs'] ?? '—'} • ${p['payment_method'] ?? ''} • ${p['payment_status'] ?? ''}',
                                  style: const TextStyle(
                                      fontWeight: FontWeight.w700)),
                              subtitle: Text(
                                  'Earning ₹${p['driver_earning_rs'] ?? '—'} • Comm ₹${p['platform_commission_rs'] ?? '—'} (${p['commission_pct'] ?? '—'}%)\nBooking ${p['booking_id'] ?? ''}'),
                              isThreeLine: true,
                              trailing: (p['payment_method'] ==
                                          'cash' &&
                                      p['payment_status'] ==
                                          'pending')
                                  ? TextButton(
                                      onPressed: _busy
                                          ? null
                                          : () =>
                                              _confirmCash(p),
                                      child: const Text(
                                          'Cash received'))
                                  : null,
                            ),
                          )),
                      const SizedBox(height: 8),
                      const Text('Settlements',
                          style: TextStyle(
                              fontWeight: FontWeight.w800)),
                      ..._settlements.map((s) => Card(
                            child: ListTile(
                              title: Text(
                                  '₹${s['amount_rs'] ?? '—'} • ${s['method'] ?? ''}'),
                              subtitle: Text(
                                  '${s['reference_no'] ?? ''} • ${s['settled_at'] ?? s['created_at'] ?? ''}'),
                            ),
                          )),
                      const SizedBox(height: 24),
                    ],
                  ),
      ),
    );
  }
}

// ---------------- Account ----------------

class _DriverAccountTab extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const _DriverAccountTab(
      {required this.session, required this.settings});

  @override
  State<_DriverAccountTab> createState() => _DriverAccountTabState();
}

class _DriverAccountTabState extends State<_DriverAccountTab> {
  final _upi = TextEditingController();
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _upi.text = widget.session.user?.upiId ?? '';
  }

  @override
  void dispose() {
    _upi.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final v = _upi.text.trim();
    if (v.isNotEmpty &&
        !RegExp(r'^[\w.\-]{2,256}@[a-zA-Z]{2,64}$')
            .hasMatch(v)) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
          content: Text('UPI ID must be in the format name@bank.')));
      return;
    }
    setState(() => _busy = true);
    final err =
        await widget.session.saveUpi(v.isEmpty ? null : v);
    if (!mounted) return;
    setState(() => _busy = false);
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text(err == null
            ? 'UPI saved.'
            : 'Save failed ($err).')));
  }

  @override
  Widget build(BuildContext context) {
    final u = widget.session.user;
    return AppScaffold(
      settings: widget.settings,
      title: 'Driver Account',
      actions: [
        IconButton(
            tooltip: 'Logout',
            icon: const Icon(Icons.logout),
            onPressed: () => widget.session.logout()),
      ],
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: ListTile(
              leading: const Icon(Icons.person, size: 40),
              title: Text(u?.name ?? '—',
                  style: const TextStyle(
                      fontWeight: FontWeight.w800)),
              subtitle: Text(
                  '${u?.phone ?? '—'}\n${u?.vehicleType ?? ''} • ${u?.vehicleNumber ?? ''}'),
              isThreeLine: true,
              trailing: Container(
                padding: const EdgeInsets.symmetric(
                    horizontal: 10, vertical: 4),
                decoration: BoxDecoration(
                    color: (u?.isVerified ?? false
                            ? Colors.green
                            : Colors.orange)
                        .withValues(alpha: 0.15),
                    borderRadius: BorderRadius.circular(20)),
                child: Text(
                    u?.isVerified ?? false
                        ? 'Verified'
                        : 'Pending',
                    style: TextStyle(
                        color: u?.isVerified ?? false
                            ? Colors.green
                            : Colors.orange,
                        fontWeight: FontWeight.w800)),
              ),
            ),
          ),
          if (!(u?.isVerified ?? false))
            const Card(
              child: Padding(
                padding: EdgeInsets.all(14),
                child: Text(
                    'Application PENDING_REVIEW — the admin will verify it; jobs will not be visible until then.'),
              ),
            ),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('UPI ID',
                        style: TextStyle(
                            fontWeight: FontWeight.w800)),
                    TextField(
                        controller: _upi,
                        decoration: const InputDecoration(
                            hintText: 'naam@bank',
                            border: OutlineInputBorder())),
                    const SizedBox(height: 8),
                    ElevatedButton(
                        onPressed: _busy ? null : _save,
                        child: Text(
                            _busy ? 'Please wait…' : 'Save UPI ID')),
                  ]),
            ),
          ),
          Card(
            child: ListTile(
              leading: const Icon(Icons.description_outlined),
              title: const Text('Driver Terms',
                  style: TextStyle(fontWeight: FontWeight.w700)),
              subtitle: const Text(
                  'Identity, vehicle, bookings, fare, conduct, payment and commission'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => Navigator.of(context).push(
                  MaterialPageRoute(
                      builder: (_) => LegalScreen(
                          settings: widget.settings,
                          page: LegalPage.driverTerms))),
            ),
          ),
          ElevatedButton(
              onPressed: () => widget.session.logout(),
              child: const Text('Logout →')),
        ],
      ),
    );
  }
}

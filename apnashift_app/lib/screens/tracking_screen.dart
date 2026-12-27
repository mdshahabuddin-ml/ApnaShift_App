import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:latlong2/latlong.dart';
import '../api/api_client.dart';
import '../api/bookings_api.dart';
import '../api/geo_api.dart';
import '../auth/session.dart';
import '../models/booking.dart';
import '../settings/app_settings.dart';
import '../widgets/app_scaffold.dart';
import 'map_widgets.dart';

/// Live tracking — tracking.html Leaflet parity (flutter_map):
/// pickup/drop/live markers + server route polyline + status badge.
/// Polls GET /api/bookings/:id/location every 10s (website: 10s poll +
/// SSE fallback pattern).
class TrackingScreen extends StatefulWidget {
  final Session session;
  final AppSettings settings;
  final String bookingId;
  const TrackingScreen(
      {super.key,
      required this.session,
      required this.settings,
      required this.bookingId});

  @override
  State<TrackingScreen> createState() => _TrackingScreenState();
}

class _TrackingScreenState extends State<TrackingScreen> {
  late final BookingsApi _api = BookingsApi(widget.session.api);
  late final GeoApi _geo = GeoApi(widget.session.api);
  Map<String, dynamic>? _snap;
  Booking? _booking;
  List<LatLng> _route = [];
  String _tiles = kOsmTiles;
  String? _error;
  bool _loading = true;
  Timer? _poll;

  /// Silent failures — 3 baar laga fail hone par screen "stale" dikhaye
  /// (pehle khamoshi se purana snapshot dikhta rehta tha).
  int _misses = 0;
  DateTime? _lastOk;
  static const Set<String> kTerminalStatus = {'delivered', 'cancelled'};

  @override
  void initState() {
    super.initState();
    _fetch();
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  /// Delivered/cancelled ke baad GPS points stop ho jate hain — poll ko
  /// zinda rakhne se sirf battery + 403/404 spam milta hai.
  void _syncPoll() {
    final active = _snap?['tracking'] is Map &&
        (_snap!['tracking'] as Map)['active'] == true;
    final status = _booking?.status;
    final done = status != null && kTerminalStatus.contains(status);
    if (done || !active) {
      _poll?.cancel();
      _poll = null;
      return;
    }
    _poll ??=
        Timer.periodic(const Duration(seconds: 10), (_) => _fetch(silent: true));
  }

  Future<void> _fetch({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final s = await _api.location(widget.bookingId, history: 10);
      if (_booking == null) {
        try {
          _booking = await _api.get(widget.bookingId);
        } catch (_) {}
        try {
          final cfg = await widget.session.api.get('/api/geo/config');
          final tpl = (cfg['tiles'] is Map)
              ? (cfg['tiles'] as Map)['template']
              : null;
          if (tpl is String && tpl.isNotEmpty) _tiles = tpl;
        } catch (_) {}
        if (_booking?.pickupLat != null &&
            _booking?.dropLat != null &&
            _route.isEmpty) {
          try {
            final r = await _geo.route(
                pickupLat: _booking!.pickupLat!,
                pickupLng: _booking!.pickupLng!,
                dropLat: _booking!.dropLat!,
                dropLng: _booking!.dropLng!);
            _route = parseRouteGeometry(r['geometry']);
          } catch (_) {}
        }
      }
      if (!mounted) return;
      setState(() {
        _snap = s;
        _loading = false;
        _error = null;
      });
      _misses = 0;
      _lastOk = DateTime.now();
      _syncPoll();
    } catch (e) {
      if (!mounted) return;
      if (isAuthError(e)) {
        _poll?.cancel();
        unawaited(widget.session.logout());
        final m = ScaffoldMessenger.of(context);
        Navigator.of(context).pop();
        m.showSnackBar(const SnackBar(
            content: Text('Your session has expired — please log in again.')));
        return;
      }
      _misses++;
      // Silent poll ki failure par purana snapshot rakhna theek hai, lekin
      // user ko pata chalna chahiye ki data stale hai (nirasha se).
      if (silent) {
        setState(() {});
        return;
      }
      setState(() {
        _error = e is ApiException
            ? 'Tracking failed (${e.code}). Try again.'
            : 'Unable to connect to the server.';
        _loading = false;
      });
    }
  }

  bool get _stale => _misses >= 3;

  @override
  Widget build(BuildContext context) {
    final tracking = _snap?['tracking'] is Map
        ? Map<String, dynamic>.from(_snap!['tracking'] as Map)
        : null;
    final driver = _snap?['driver'] is Map
        ? Map<String, dynamic>.from(_snap!['driver'] as Map)
        : null;
    final points = (_snap?['points'] ?? []) as List;
    final latest = points.isNotEmpty && points.first is Map
        ? Map<String, dynamic>.from(points.first as Map)
        : null;
    return AppScaffold(
      settings: widget.settings,
      title: 'Track live',
      body: RefreshIndicator(
        onRefresh: () => _fetch(),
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
                    padding: const EdgeInsets.all(16),
                    children: [
                      TripMap(
                        pickupLat: _booking?.pickupLat,
                        pickupLng: _booking?.pickupLng,
                        dropLat: _booking?.dropLat,
                        dropLng: _booking?.dropLng,
                        liveLat: latest == null
                            ? null
                            : double.tryParse(
                                '${latest['lat']}'),
                        liveLng: latest == null
                            ? null
                            : double.tryParse(
                                '${latest['lng']}'),
                        route: _route,
                        tileTemplate: _tiles,
                      ),
                      const SizedBox(height: 8),
                      if (_stale)
                        Card(
                          color: Colors.amber.shade50,
                          child: ListTile(
                            leading:
                                const Icon(Icons.signal_wifi_off, size: 20),
                            title: const Text(
                                'Live location may be outdated',
                                style: TextStyle(
                                    fontWeight: FontWeight.w700,
                                    fontSize: 14)),
                            subtitle: Text(
                                _lastOk == null
                                    ? 'Could not reach the server.'
                                    : 'Last updated at '
                                        '${TimeOfDay.fromDateTime(_lastOk!).format(context)} — pull down to retry.',
                                style: const TextStyle(fontSize: 12)),
                          ),
                        ),
                      Card(
                        child: ListTile(
                          title: Text(
                              'Status: ${_snap?['booking_status'] ?? '—'}',
                              style: const TextStyle(
                                  fontWeight: FontWeight.w800)),
                          subtitle: Text(
                              'Tracking: ${tracking?['state'] ?? '—'} • Updated: ${tracking?['last_updated'] ?? '—'} (${tracking?['age_s'] ?? '—'}s ago)'),
                        ),
                      ),
                      if (_booking?.status == 'in_transit' && _booking?.deliveryOtp != null)
                        Card(
                          color: Colors.green.shade50,
                          child: Padding(
                            padding: const EdgeInsets.all(14),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text('Delivery Verification Code',
                                    style: TextStyle(
                                        fontWeight: FontWeight.w800,
                                        color: Colors.green)),
                                const SizedBox(height: 8),
                                Row(
                                  children: [
                                    Text(
                                      _booking!.deliveryOtp!,
                                      style: const TextStyle(
                                          fontSize: 28,
                                          fontWeight: FontWeight.w800,
                                          letterSpacing: 4),
                                    ),
                                    const SizedBox(width: 12),
                                    IconButton(
                                      icon: const Icon(Icons.copy, size: 20),
                                      onPressed: () {
                                        Clipboard.setData(
                                            ClipboardData(text: _booking!.deliveryOtp!));
                                        ScaffoldMessenger.of(context).showSnackBar(
                                            const SnackBar(content: Text('Delivery code copied.')));
                                      },
                                      tooltip: 'Copy code',
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 4),
                                const Text(
                                  'Share this 6-digit code with the driver only at drop-off to complete the delivery.',
                                  style: TextStyle(fontSize: 12, color: Colors.grey),
                                ),
                              ],
                            ),
                          ),
                        ),
                      if (driver != null)
                        Card(
                          child: ListTile(
                            leading: const Icon(Icons.local_shipping),
                            title: Text('${driver['name'] ?? ''}',
                                style: const TextStyle(
                                    fontWeight: FontWeight.w700)),
                            subtitle: Text(
                                '${driver['vehicle_type'] ?? ''} • ${driver['vehicle_number'] ?? ''}'),
                          ),
                        ),
                      Card(
                        child: Padding(
                          padding: const EdgeInsets.all(14),
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text('Live location',
                                    style: TextStyle(
                                        fontWeight: FontWeight.w800)),
                                const SizedBox(height: 6),
                                Text(latest == null
                                    ? 'No location yet — it will show once the driver shares it.'
                                    : 'Lat ${latest['lat']}, Lng ${latest['lng']} (±${latest['accuracy_m'] ?? '—'}m)'),
                                if (latest != null)
                                  Text(
                                      'Speed ${latest['speed_mps'] ?? '—'} m/s • Heading ${latest['heading_deg'] ?? '—'}°'),
                                Text(
                                    'Points: ${tracking?['points_count'] ?? points.length}'),
                              ]),
                        ),
                      ),
                      OutlinedButton(
                          onPressed: () => _fetch(),
                          child: const Text('Refresh ↻')),
                      const SizedBox(height: 24),
                    ],
                  ),
      ),
    );
  }
}

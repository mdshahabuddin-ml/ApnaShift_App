import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import '../api/api_client.dart';
import '../api/bookings_api.dart';
import '../auth/session.dart';
import '../models/booking.dart';
import '../settings/app_settings.dart';
import '../widgets/app_scaffold.dart';
import 'tracking_screen.dart';

/// Humanized status labels for UI display.
const Map<String, String> _statusLabel = {
  'pending': 'Pending',
  'accepted': 'Driver assigned',
  'arrived': 'Driver arrived',
  'in_transit': 'On the way',
  'delivered': 'Delivered',
  'cancelled': 'Cancelled',
};

/// Humanized vehicle type labels for UI display.
const Map<String, String> _vehicleLabel = {
  'pickup': 'Pickup',
  'mini_truck': 'Mini Truck',
  'mini_tractor': 'Mini Tractor',
};

/// Humanized cancel reason labels for UI display.
const Map<String, String> _cancelReasonLabel = {
  'wrong_pickup': 'Wrong pickup location',
  'wrong_drop': 'Wrong drop location',
  'wrong_vehicle': 'Wrong vehicle type',
  'changed_plan': 'Changed plans',
  'duplicate': 'Duplicate booking',
  'driver_issue': 'Driver issue',
  'other': 'Other',
};

/// Format DateTime to local string (e.g., "Oct 22, 2026 2:30 PM").
String _fmtLocal(DateTime? dt) {
  if (dt == null) return '—';
  final local = dt.toLocal();
  return DateFormat('MMM d, yyyy h:mm a').format(local);
}
class BookingDetailScreen extends StatefulWidget {
  final Session session;
  final AppSettings settings;
  final String bookingId;
  const BookingDetailScreen(
      {super.key,
      required this.session,
      required this.settings,
      required this.bookingId});

  @override
  State<BookingDetailScreen> createState() => _BookingDetailScreenState();
}

class _BookingDetailScreenState extends State<BookingDetailScreen> {
  late final BookingsApi _api = BookingsApi(widget.session.api);
  Booking? _b;
  Map<String, dynamic>? _rating;
  String? _error;
  bool _loading = true;
  bool _busy = false;
  final _dispute = TextEditingController();
  int _stars = 0;
  final _comment = TextEditingController();

  /// Auto-refresh: driver accept/arrive/track ki status badalti rehti hai,
  /// aur customer ko tab-tak pata hi nahi chalta ki driver aa chuka hai
  /// (manual pull-to-refresh tak). Non-terminal status par 10s poll, aur
  /// delivered/cancelled par band.
  Timer? _poll;
  static const Set<String> _terminal = {'delivered', 'cancelled'};

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _poll?.cancel();
    _dispute.dispose();
    _comment.dispose();
    super.dispose();
  }

  void _syncPoll() {
    final done = _b == null || _terminal.contains(_b!.status);
    if (done) {
      _poll?.cancel();
      _poll = null;
      return;
    }
    _poll ??= Timer.periodic(const Duration(seconds: 10), (_) {
      if (!mounted) {
        _poll?.cancel();
        return;
      }
      _load(silent: true);
    });
  }

  /// [silent] = background poll: purana data rehne do, sirf naya daalo.
  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final b = await _api.get(widget.bookingId);
      Map<String, dynamic>? r;
      if (b.rateable) {
        r = await _api.getRating(widget.bookingId);
      }
      if (!mounted) return;
      setState(() {
        _b = b;
        _rating = r;
        _loading = false;
      });
      _syncPoll();
    } catch (e) {
      if (!mounted) return;
      if (isAuthError(e)) {
        _sessionExpired();
        return;
      }
      // Silent poll ki failure me existing view ko blank mat karo; sirf
      // tab dikhao jab pehle se kuch nahi hai (ya manual load thi).
      if (silent && _b != null) return;
      setState(() {
        _error = e is ApiException
            ? 'Failed to load (${e.code}). Pull to refresh.'
            : 'Unable to connect to the server.';
        _loading = false;
      });
    }
  }

  /// Dead token — logout + wapas previous screen, warna user stale
  /// screen par reh kar har action me same error dekhta rehta hai.
  void _sessionExpired() {
    unawaited(widget.session.logout());
    if (!mounted) return;
    final m = ScaffoldMessenger.of(context);
    Navigator.of(context).pop();
    m.showSnackBar(
        const SnackBar(content: Text('Your session has expired — please log in again.')));
  }

  Future<void> _cancel(String reason) async {
    setState(() => _busy = true);
    try {
      final b = await _api.cancel(widget.bookingId, reason);
      if (!mounted) return;
      setState(() {
        _b = b;
        _busy = false;
      });
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('Booking cancelled.')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      if (isAuthError(e)) {
        _sessionExpired();
        return;
      }
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(e is ApiException
              ? 'Cancel failed (${e.code})'
              : 'Cancel failed — try again.')));
    }
  }

  Future<void> _sendDispute() async {
    final reason = _dispute.text.trim();
    if (reason.length < 3) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Reason must be at least 3 characters.')));
      return;
    }
    setState(() => _busy = true);
    try {
      final b = await _api.dispute(widget.bookingId, reason);
      if (!mounted) return;
      setState(() {
        _b = b;
        _busy = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Issue reported — the admin will review it.')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(e is ApiException
              ? 'Report failed (${e.code})'
              : 'Report failed — try again.')));
    }
  }

  Future<void> _rate() async {
    if (_stars < 1 || _stars > 5) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Select 1 to 5 stars.')));
      return;
    }
    setState(() => _busy = true);
    try {
      final r = await _api.submitRating(
          widget.bookingId, _stars, _comment.text.trim());
      if (!mounted) return;
      setState(() {
        _rating = r;
        _busy = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Rating submitted — thank you!')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(e is ApiException
              ? 'Rating failed (${e.code})'
              : 'Rating failed — try again.')));
    }
  }

  void _askCancel() {
    String reason = cancelReasons.first;
    showDialog(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Cancel booking?'),
        content: DropdownButtonFormField<String>(
          initialValue: reason,
          items: cancelReasons
              .map((r) => DropdownMenuItem(value: r, child: Text(r)))
              .toList(),
          onChanged: (v) => reason = v ?? cancelReasons.first,
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(c), child: const Text('Go back')),
          ElevatedButton(
              onPressed: () {
                Navigator.pop(c);
                _cancel(reason);
              },
              child: const Text('Yes, cancel')),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: widget.settings,
      title: 'Trip',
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
                    padding: const EdgeInsets.all(16),
                    children: [
                      _statusCard(),
                      _routeCard(),
                      _otpCard(),
                      _payCard(),
                      if (_b!.driver != null) _driverCard(),
                      _actions(),
                      _disputeCard(),
                      if (_b!.rateable) _ratingCard(),
                      const SizedBox(height: 24),
                    ],
                  ),
      ),
    );
  }

  Widget _pill(String s) {
    final label = _statusLabel[s] ?? s;
    Color c = Colors.grey;
    if (s == 'delivered') c = Colors.green;
    if (s == 'cancelled') c = Colors.red;
    if (s == 'in_transit' || s == 'arrived' || s == 'accepted') c = Colors.blue;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration:
          BoxDecoration(color: c.withValues(alpha: 0.15), borderRadius: BorderRadius.circular(20)),
      child: Text(label,
          style: TextStyle(color: c, fontWeight: FontWeight.w800)),
    );
  }

  Widget _statusCard() => Card(
        child: ListTile(
          title: Text('Trip • ${_vehicleLabel[_b!.vehicleType] ?? _b!.vehicleType}',
              style: const TextStyle(fontWeight: FontWeight.w800)),
          subtitle: Text(
              'Created ${_fmtLocal(_b!.createdAt)}'),
          trailing: _pill(_b!.status),
        ),
      );

  Widget _otpCard() {
    if (_b!.status != 'in_transit' || _b!.deliveryOtp == null) {
      return const SizedBox.shrink();
    }
    return Card(
      color: Colors.green.shade50,
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Delivery Verification Code',
                style: TextStyle(fontWeight: FontWeight.w800, color: Colors.green)),
            const SizedBox(height: 8),
            Row(
              children: [
                Text(
                  _b!.deliveryOtp!,
                  style: const TextStyle(
                      fontSize: 28, fontWeight: FontWeight.w800, letterSpacing: 4),
                ),
                const SizedBox(width: 12),
                IconButton(
                  icon: const Icon(Icons.copy, size: 20),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: _b!.deliveryOtp!));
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
    );
  }

  Widget _routeCard() => Card(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('Pickup: ${_b!.pickupAddress ?? '—'}'),
                Text('Drop: ${_b!.dropAddress ?? '—'}'),
                if (_b!.distanceKm != null)
                  Text('Distance: ${_b!.distanceKm} km'),
                if (_b!.scheduledTime != null)
                  Text('Scheduled: ${_fmtLocal(_b!.scheduledTime)}'),
                Text(
                    'Fare: ₹${_b!.priceRs?.toStringAsFixed(0) ?? '—'} (${_b!.paymentMethod})'),
                Text('Items: ${_b!.itemDescription?.isNotEmpty == true ? _b!.itemDescription! : '—'}'),
                if (_b!.status == 'cancelled' && _b!.cancelReason != null)
                  Text('Cancel: ${_cancelReasonLabel[_b!.cancelReason] ?? _b!.cancelReason} (${_b!.cancelledBy ?? ''})',
                      style: const TextStyle(color: Colors.red)),
                if (_b!.disputed)
                  Text('Disputed: ${_b!.disputeReason ?? ''}',
                      style: const TextStyle(color: Colors.orange)),
              ]),
        ),
      );

  Widget _payCard() {
    final upi = _b!.driver?.upiId;
    final isUpi = _b!.paymentMethod == 'upi';
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('Payment',
                  style: TextStyle(fontWeight: FontWeight.w800)),
              Text(
                  'Method ${_b!.paymentMethod} • Status ${_b!.payment?.status ?? '—'}'),
              if (isUpi && upi != null) ...[
                const SizedBox(height: 6),
                Text(upi,
                    style: const TextStyle(
                        fontSize: 18, fontWeight: FontWeight.w800)),
                TextButton.icon(
                  icon: const Icon(Icons.copy, size: 16),
                  label: const Text('Copy UPI'),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: upi));
                    ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('UPI copied.')));
                  },
                ),
              ],
            ]),
      ),
    );
  }

  Widget _driverCard() => Card(
        child: ListTile(
          leading: const Icon(Icons.person),
          title: Text(_b!.driver!.name,
              style: const TextStyle(fontWeight: FontWeight.w700)),
          subtitle: Text(
              '${_b!.driver!.vehicleType} • ${_b!.driver!.vehicleNumber}'),
        ),
      );

  Widget _actions() => Wrap(
        spacing: 8,
        runSpacing: 8,
        children: [
          if (_b!.trackable)
            ElevatedButton(
                onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                    builder: (_) => TrackingScreen(
                        session: widget.session,
                        settings: widget.settings,
                        bookingId: _b!.id))),
                child: const Text('Track live →')),
          if (_b!.cancellable)
            OutlinedButton(
                onPressed: _busy ? null : _askCancel,
                style: OutlinedButton.styleFrom(foregroundColor: Colors.red),
                child: const Text('Cancel Booking')),
        ],
      );

  Widget _disputeCard() => Card(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('Report an issue',
                    style: TextStyle(fontWeight: FontWeight.w800)),
                TextField(
                    controller: _dispute,
                    maxLength: 500,
                    decoration: const InputDecoration(
                        hintText: 'Enter the reason (min 3 characters)',
                        border: OutlineInputBorder())),
                const SizedBox(height: 8),
                OutlinedButton(
                    onPressed: _busy ? null : _sendDispute,
                    child: const Text('Send')),
              ]),
        ),
      );

  Widget _ratingCard() {
    if (_rating != null) {
      return Card(
        child: ListTile(
          title: Text('★ ${_rating!['stars'] ?? ''} — rated',
              style: const TextStyle(fontWeight: FontWeight.w800)),
          subtitle: Text('${_rating!['comment'] ?? ''}'),
        ),
      );
    }
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('Rate trip',
                  style: TextStyle(fontWeight: FontWeight.w800)),
              Row(
                children: List.generate(
                    5,
                    (i) => IconButton(
                        icon: Icon(Icons.star,
                            color: i < _stars
                                ? Colors.amber
                                : Colors.grey),
                        onPressed: () =>
                            setState(() => _stars = i + 1))),
              ),
              TextField(
                  controller: _comment,
                  maxLength: 500,
                  decoration: const InputDecoration(
                      hintText: 'Comment (optional)',
                      border: OutlineInputBorder())),
              const SizedBox(height: 8),
              ElevatedButton(
                  onPressed: _busy ? null : _rate,
                  child: const Text('Submit rating')),
            ]),
      ),
    );
  }
}

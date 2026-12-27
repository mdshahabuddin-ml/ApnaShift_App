import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Android foreground service (location type) wrapper — keeps the driver
/// process alive while live-location sharing is on, so the 5s GPS timer
/// keeps posting after the app is backgrounded. No-op on other platforms
/// and in unit tests (MissingPluginException swallowed, best-effort).
class ForegroundLocation {
  static const _channel = MethodChannel('apnashift/foreground_location');

  static Future<void> start() async {
    if (defaultTargetPlatform != TargetPlatform.android) return;
    try {
      await _channel.invokeMethod('start');
    } catch (_) {
      // Best-effort: sharing still works while the app is foregrounded.
    }
  }

  static Future<void> stop() async {
    if (defaultTargetPlatform != TargetPlatform.android) return;
    try {
      await _channel.invokeMethod('stop');
    } catch (_) {
      // best-effort
    }
  }
}

import 'dart:math';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import '../api/api_client.dart';

/// Push token registration using Firebase Cloud Messaging (FCM).
/// Registers real FCM device tokens with the backend for push delivery.
/// Best-effort: never throws, never blocks booking/login flows.
class PushTokens {
  static const _store = FlutterSecureStorage();

  /// Get or generate a persistent install ID (used as fallback/device ID)
  static Future<String> installId() async {
    try {
      const key = 'apnashift_install_id';
      final existing = await _store.read(key: key);
      if (existing != null && existing.isNotEmpty) return existing;
      final id =
          'android-${DateTime.now().microsecondsSinceEpoch}-${Random().nextInt(999999)}';
      await _store.write(key: key, value: id);
      return id;
    } catch (_) {
      return 'android-${DateTime.now().microsecondsSinceEpoch}';
    }
  }

  /// Register the FCM device token with the backend.
  /// Called on login, token refresh, and app start.
  static Future<void> register(ApiClient api) async {
    try {
      final fcm = FirebaseMessaging.instance;
      final token = await fcm.getToken();
      if (token == null) {
        if (kDebugMode) debugPrint('[PushTokens] FCM token not available, skipping registration');
        return;
      }

      await api.post('/api/notifications/device-tokens',
          body: {'platform': 'android', 'token': token});
      if (kDebugMode) debugPrint('[PushTokens] FCM token registered: ${token.substring(0, 20)}...');
    } catch (e) {
      if (kDebugMode) debugPrint('[PushTokens] Registration failed: $e');
      // Best-effort — never blocks login/booking flows
    }
  }

  /// Unregister the FCM device token from the backend.
  /// Called on logout.
  static Future<void> unregister(ApiClient api) async {
    try {
      final token = await FirebaseMessaging.instance.getToken();
      if (token == null) return;

      await api.delete('/api/notifications/device-tokens',
          body: {'token': token});
      if (kDebugMode) debugPrint('[PushTokens] FCM token unregistered');
    } catch (e) {
      if (kDebugMode) debugPrint('[PushTokens] Unregister failed: $e');
      // Best-effort
    }
  }
}
import 'dart:async';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import '../api/api_client.dart';
import '../auth/session.dart';
import '../auth/driver_session.dart';
import '../auth/admin_session.dart';

/// FCM push notification service for ApnaShift.
/// Handles token registration, foreground/background message handling,
/// local notification display, and deep linking on notification tap.
class FCMService {
  static final FCMService _instance = FCMService._internal();
  factory FCMService() => _instance;
  FCMService._internal();

  final FirebaseMessaging _messaging = FirebaseMessaging.instance;
  final FlutterLocalNotificationsPlugin _localNotifications =
      FlutterLocalNotificationsPlugin();

  StreamSubscription<RemoteMessage>? _messageSubscription;
  StreamSubscription<RemoteMessage>? _backgroundSubscription;

  // Notification channel IDs
  static const String _defaultChannelId = 'apnashift_default';
  static const String _bookingChannelId = 'apnashift_bookings';
  static const String _driverChannelId = 'apnashift_driver';
  static const String _adminChannelId = 'apnashift_admin';

  // Callbacks for deep linking
  Function(Map<String, dynamic>)? _onNotificationTap;

  bool _initialized = false;

  /// Initialize FCM and local notifications.
  /// Call this early in app startup (e.g., in main.dart after Firebase.initializeApp()).
  Future<void> initialize() async {
    if (_initialized) return;

    // Request permissions (iOS/macOS)
    await _requestPermissions();

    // Initialize local notifications
    await _initLocalNotifications();

    // Get initial token
    await _registerToken();

    // Listen for token refresh
    _messaging.onTokenRefresh.listen(_onTokenRefresh);

    // Foreground message handler
    FirebaseMessaging.onMessage.listen(_handleForegroundMessage);

    // Background message handler (when app is terminated)
    FirebaseMessaging.onBackgroundMessage(_firebaseMessagingBackgroundHandler);

    // Handle notification tap when app is in background but not terminated
    FirebaseMessaging.onMessageOpenedApp.listen(_handleNotificationTap);

    // Handle notification tap when app is terminated (cold start)
    final initialMessage = await _messaging.getInitialMessage();
    if (initialMessage != null) {
      _handleNotificationTap(initialMessage);
    }

    _initialized = true;
    if (kDebugMode) debugPrint('[FCM] Service initialized');
  }

  /// Set callback for notification tap (deep linking)
  void setOnNotificationTap(Function(Map<String, dynamic>) callback) {
    _onNotificationTap = callback;
  }

  /// Request notification permissions (iOS/macOS)
  Future<void> _requestPermissions() async {
    final settings = await _messaging.requestPermission(
      alert: true,
      badge: true,
      sound: true,
      provisional: false,
    );
    if (kDebugMode) debugPrint('[FCM] Permission status: ${settings.authorizationStatus}');
  }

  /// Initialize flutter_local_notifications with Android/iOS channels
  Future<void> _initLocalNotifications() async {
    const androidInit = AndroidInitializationSettings('@mipmap/ic_launcher');
    const iosInit = DarwinInitializationSettings(
      requestAlertPermission: true,
      requestBadgePermission: true,
      requestSoundPermission: true,
    );
    const initSettings = InitializationSettings(
      android: androidInit,
      iOS: iosInit,
    );

    await _localNotifications.initialize(
      initSettings,
      onDidReceiveNotificationResponse: _onLocalNotificationTap,
    );

    // Create Android notification channels
    final androidPlugin = _localNotifications
        .resolvePlatformSpecificImplementation<
            AndroidFlutterLocalNotificationsPlugin>();

    if (androidPlugin != null) {
      await androidPlugin.createNotificationChannel(
        const AndroidNotificationChannel(
          'apnashift_default',
          'ApnaShift Notifications',
          description: 'General notifications for bookings and updates',
          importance: Importance.high,
          enableVibration: true,
          playSound: true,
        ),
      );
      await androidPlugin.createNotificationChannel(
        const AndroidNotificationChannel(
          'apnashift_bookings',
          'Booking Updates',
          description: 'Booking status changes and trip updates',
          importance: Importance.high,
          enableVibration: true,
          playSound: true,
        ),
      );
      await androidPlugin.createNotificationChannel(
        const AndroidNotificationChannel(
          'apnashift_driver',
          'Driver Notifications',
          description: 'Trip assignments, status updates for drivers',
          importance: Importance.high,
          enableVibration: true,
          playSound: true,
        ),
      );
      await androidPlugin.createNotificationChannel(
        const AndroidNotificationChannel(
          'apnashift_admin',
          'Admin Alerts',
          description: 'System alerts and admin notifications',
          importance: Importance.high,
          enableVibration: true,
          playSound: true,
        ),
      );
    }
  }

  /// Register FCM token with backend
  Future<void> _registerToken() async {
    try {
      final token = await _messaging.getToken();
      if (token == null) {
        if (kDebugMode) debugPrint('[FCM] No token available');
        return;
      }
      if (kDebugMode) debugPrint('[FCM] Token: ${token.substring(0, 20)}...');

      // Register with backend based on current user role
      await _registerTokenWithBackend(token);
    } catch (e) {
      if (kDebugMode) debugPrint('[FCM] Token registration failed: $e');
    }
  }

  /// Register token with backend based on current session
  Future<void> _registerTokenWithBackend(String token) async {
    try {
      // Try customer session first
      final session = Session();
      if (session.loggedIn) {
        await _apiPost('/api/notifications/device-tokens',
            body: {'platform': 'android', 'token': token});
        if (kDebugMode) debugPrint('[FCM] Token registered for customer');
        return;
      }
    } catch (_) {}

    try {
      // Try driver session
      final driverSession = DriverSession();
      if (driverSession.loggedIn) {
        await _apiPost('/api/notifications/device-tokens',
            body: {'platform': 'android', 'token': token});
        if (kDebugMode) debugPrint('[FCM] Token registered for driver');
        return;
      }
    } catch (_) {}

    try {
      // Try admin session
      final adminSession = AdminSession();
      if (adminSession.loggedIn) {
        await _apiPost('/api/notifications/device-tokens',
            body: {'platform': 'android', 'token': token});
        if (kDebugMode) debugPrint('[FCM] Token registered for admin');
        return;
      }
    } catch (_) {}

    if (kDebugMode) debugPrint('[FCM] No active session to register token');
  }

  /// Simple API post helper
  Future<void> _apiPost(String path, {required Map<String, dynamic> body}) async {
    final api = ApiClient();
    await api.post(path, body: body);
  }

  /// Handle token refresh
  Future<void> _onTokenRefresh(String newToken) async {
    if (kDebugMode) debugPrint('[FCM] Token refreshed');
    await _registerTokenWithBackend(newToken);
  }

  /// Handle foreground message
  Future<void> _handleForegroundMessage(RemoteMessage message) async {
    if (kDebugMode) debugPrint('[FCM] Foreground message: ${message.messageId}');
    if (kDebugMode) debugPrint('[FCM] Data: ${message.data}');

    // Show local notification
    await _showLocalNotification(message);

    // If app handles navigation, could trigger UI update here
  }

  /// Handle notification tap (app in background)
  void _handleNotificationTap(RemoteMessage message) {
    if (kDebugMode) debugPrint('[FCM] Notification tapped: ${message.messageId}');
    if (kDebugMode) debugPrint('[FCM] Data: ${message.data}');

    if (_onNotificationTap != null) {
      _onNotificationTap!(message.data);
    }
  }

  /// Handle local notification tap
  void _onLocalNotificationTap(NotificationResponse response) {
    if (kDebugMode) debugPrint('[FCM] Local notification tapped: ${response.payload}');
    if (response.payload != null && _onNotificationTap != null) {
      try {
        final data = Map<String, dynamic>.from(
            Uri.parse('?${response.payload}').queryParameters);
        _onNotificationTap!(data);
      } catch (e) {
        if (kDebugMode) debugPrint('[FCM] Failed to parse notification payload: $e');
      }
    }
  }

  /// Show local notification using flutter_local_notifications
  Future<void> _showLocalNotification(RemoteMessage message) async {
    final notification = message.notification;
    final data = message.data;

    // Determine channel based on message type/data
    String channelId = _defaultChannelId;
    if (data['type'] != null) {
      switch (data['type']) {
        case 'booking_created':
        case 'booking_accepted':
        case 'driver_arrived':
        case 'trip_started':
        case 'trip_completed':
        case 'booking_cancelled':
          channelId = _bookingChannelId;
          break;
        case 'assignment_received':
          channelId = _driverChannelId;
          break;
        case 'admin_alert':
          channelId = _adminChannelId;
          break;
      }
    }

    final androidDetails = AndroidNotificationDetails(
      channelId,
      _getChannelName(channelId),
      channelDescription: _getChannelDescription(channelId),
      importance: Importance.high,
      priority: Priority.high,
      showWhen: true,
      enableVibration: true,
      playSound: true,
      icon: '@mipmap/ic_launcher',
      styleInformation: BigTextStyleInformation(
        notification?.body ?? data['body'] ?? '',
        htmlFormatBigText: true,
        contentTitle: notification?.title ?? data['title'] ?? 'ApnaShift',
        htmlFormatContentTitle: true,
      ),
    );

    const iosDetails = DarwinNotificationDetails(
      presentAlert: true,
      presentBadge: true,
      presentSound: true,
    );

    final details = NotificationDetails(
      android: androidDetails,
      iOS: iosDetails,
    );

    // Create payload for deep linking
    final payload = data.entries
        .map((e) => '${Uri.encodeComponent(e.key)}=${Uri.encodeComponent(e.value)}')
        .join('&');

    await _localNotifications.show(
      message.hashCode,
      notification?.title ?? data['title'] ?? 'ApnaShift',
      notification?.body ?? data['body'] ?? '',
      details,
      payload: payload.isNotEmpty ? payload : null,
    );
  }

  String _getChannelName(String channelId) {
    switch (channelId) {
      case 'apnashift_bookings':
        return 'Booking Updates';
      case 'apnashift_driver':
        return 'Driver Notifications';
      case 'apnashift_admin':
        return 'Admin Alerts';
      default:
        return 'ApnaShift Notifications';
    }
  }

  String _getChannelDescription(String channelId) {
    switch (channelId) {
      case 'apnashift_bookings':
        return 'Booking status changes and trip updates';
      case 'apnashift_driver':
        return 'Trip assignments, status updates for drivers';
      case 'apnashift_admin':
        return 'System alerts and admin notifications';
      default:
        return 'General notifications for bookings and updates';
    }
  }

  /// Unregister token from backend (on logout)
  Future<void> unregisterToken() async {
    try {
      final token = await _messaging.getToken();
      if (token != null) {
        final api = ApiClient();
        await api.delete('/api/notifications/device-tokens',
            body: {'token': token});
        if (kDebugMode) debugPrint('[FCM] Token unregistered');
      }
    } catch (e) {
      if (kDebugMode) debugPrint('[FCM] Token unregister failed: $e');
    }
  }

  /// Dispose resources
  void dispose() {
    _messageSubscription?.cancel();
    _backgroundSubscription?.cancel();
    _initialized = false;
  }
}

/// Background message handler (must be top-level function)
@pragma('vm:entry-point')
Future<void> _firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  await Firebase.initializeApp();
  if (kDebugMode) debugPrint('[FCM] Background message: ${message.messageId}');
  if (kDebugMode) debugPrint('[FCM] Background data: ${message.data}');

  // Note: Can't show local notifications from background isolate directly
  // flutter_local_notifications doesn't work in background isolate
  // FCM will show notification automatically if notification payload is present
}
import 'package:flutter/foundation.dart' show kDebugMode;
import '../config/api_config.dart';

/// End-user error strings — internal details (IP, URL, dart-define commands,
/// raw error codes) SIRF debug builds me; release builds hamesha friendly
/// rakhte hain (koi internal IP/technical detail user ko nahi dikhti).
/// UI/UX same rehta hai — sirf message text badalta hai.

/// Server unreachable (network_error / timeout / SocketException).
String networkErrorMessage() {
  if (kDebugMode) {
    return 'Unable to connect to the server ($apiBaseUrl). '
        'Backend chal raha hai? cd apnashift-backend && npm run dev — '
        'phone ke liye run-phone.ps1 use karo.';
  }
  return 'Unable to connect to the server. Please check your internet connection and try again.';
}

/// Release build me API_BASE_URL missing (build misconfigured).
String apiBaseUrlMissingMessage() {
  if (kDebugMode) {
    return 'API_BASE_URL set nahi hai — flutter run --dart-define='
        'API_BASE_URL=http://10.0.2.2:3000 (emulator) ya run-phone.ps1 (phone).';
  }
  return 'Something went wrong. Please update the app and try again.';
}

/// Unknown/backend error code — debug me code dikhao (dev ke liye),
/// release me generic friendly message (technical detail user ko nahi).
String unknownErrorMessage(String code, {String fallback = 'Something went wrong. Please try again.'}) {
  if (kDebugMode) return '$fallback ($code)';
  return fallback;
}

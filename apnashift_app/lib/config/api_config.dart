// API base URL — poori app me YEHI EK JAGAH se aata hai.
// Production URL (Railway) hataya gaya — koi URL hardcode nahi hota
// (D5: Railway wind-down ≈ Oct 2026; local MSSQL backend = default).
//
// Debug (flutter run): default http://10.0.2.2:3000 → Android emulator
//   bina flags ke local backend se connect karta hai.
//   Real phone (debug): --dart-define=API_BASE_URL=http://<laptop-LAN-IP>:3000
//   Tunnel se:          --dart-define=API_BASE_URL=https://<id>.trycloudflare.com
// Release: API_BASE_URL define ZAROORI hai — warna app fail-fast karta hai
//   (error code api_base_url_missing), galat/unknown URL par silently nahi jata.
//
// Android guard: localhost/127.0.0.1 = phone/emulator ka APNA loopback
// (backend kabhi usme nahi chalta) — common --dart-define galti ko
// emulator ke host-alias 10.0.2.2 me rewrite karke self-heal karte hain.
// Physical phone par 10.0.2.2 bhi nahi chalega — LAN-IP wala define hi sahi.
// Real LAN IPs (10.x/192.168.x/172.16-31.x) KABHI rewrite nahi hote:
// run-phone.ps1 real phone par laptop ka LAN IP pass karta hai jo device
// se directly reachable hota hai (purana debug rewrite isko 10.0.2.2 me
// badal deta tha → real phone par connection failure).
import 'package:flutter/foundation.dart'
    show TargetPlatform, defaultTargetPlatform, kDebugMode;

const String _envApiBaseUrl = String.fromEnvironment(
  'API_BASE_URL',
  defaultValue: kDebugMode ? 'http://10.0.2.2:3000' : '',
);

/// Runtime-resolved base URL (compile-time env + Android localhost guard).
final String apiBaseUrl = resolveApiBaseUrl(_envApiBaseUrl);

/// Android par localhost/127.0.0.1 ko emulator host-alias 10.0.2.2 me
/// rewrite karta hai; baaki sab URLs (LAN IP, tunnel, prod) untouched.
String resolveApiBaseUrl(String raw) {
  if (raw.isEmpty) return raw;
  // Strip trailing slash — Express /api routes don't match //api/...
  var normalized = raw.endsWith('/') ? raw.substring(0, raw.length - 1) : raw;
  if (defaultTargetPlatform != TargetPlatform.android) return normalized;
  final uri = Uri.tryParse(normalized);
  if (uri == null) return normalized;
  final host = uri.host.toLowerCase();
  // Localhost/127.0.0.1 → emulator host alias
  if (host == 'localhost' || host == '127.0.0.1') {
    return uri.replace(host: '10.0.2.2').toString();
  }
  return normalized;
}

/// Emulator ke liye purana local URL (docs + error hints me use karo).
const String apiLocalEmulatorUrl = 'http://10.0.2.2:3000';

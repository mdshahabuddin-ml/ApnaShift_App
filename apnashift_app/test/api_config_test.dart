// api_config regression:
//   - Android par localhost/127.0.0.1 → 10.0.2.2 rewrite (emulator self-heal)
//   - Real phone LAN IPs (10.x/192.168.x/172.16-31.x) are NEVER rewritten —
//     run-phone.ps1 passes the laptop LAN IP; the old debug-mode rewrite
//     clobbered it to 10.0.2.2 and broke every real-phone debug run.
//   - empty = fail-fast (release builds need --dart-define=API_BASE_URL).
import 'package:flutter_test/flutter_test.dart';
import 'package:apnashift_app/config/api_config.dart';

void main() {
  test('apiBaseUrl non-empty in debug (emulator default)', () {
    // flutter test debug mode me aata hai → default http://10.0.2.2:3000.
    expect(apiBaseUrl, isNotEmpty);
    expect(apiLocalEmulatorUrl, 'http://10.0.2.2:3000');
  });

  test('localhost guard — _resolveBaseUrl behavior via platform default', () {
    // flutter test ka defaultTargetPlatform android hota hai, isliye
    // resolve hokar aaya URL kabhi localhost/127.0.0.1 nahi hona chahiye.
    final uri = Uri.parse(apiBaseUrl);
    expect(uri.host, isNot('localhost'));
    expect(uri.host, isNot('127.0.0.1'));
  });

  test('resolveApiBaseUrl — localhost/127.0.0.1 rewritten to 10.0.2.2', () {
    expect(resolveApiBaseUrl('http://localhost:3000'), 'http://10.0.2.2:3000');
    expect(resolveApiBaseUrl('http://127.0.0.1:3000'), 'http://10.0.2.2:3000');
    expect(resolveApiBaseUrl('http://localhost:3000/'), 'http://10.0.2.2:3000');
    expect(resolveApiBaseUrl('https://localhost:8443'), 'https://10.0.2.2:8443');
  });

  test('resolveApiBaseUrl — real phone LAN IPs are NEVER rewritten', () {
    // Regression: purana kDebugMode LAN rewrite in sab ko 10.0.2.2 bana
    // deta tha — run-phone.ps1 on real phones must pass through untouched.
    expect(resolveApiBaseUrl('http://10.112.245.26:3000'),
        'http://10.112.245.26:3000');
    expect(
        resolveApiBaseUrl('http://10.161.117.26:3000'), 'http://10.161.117.26:3000');
    expect(resolveApiBaseUrl('http://192.168.1.42:3000'),
        'http://192.168.1.42:3000');
    expect(resolveApiBaseUrl('http://172.16.0.9:3000'), 'http://172.16.0.9:3000');
    expect(resolveApiBaseUrl('http://172.31.255.7:3000'),
        'http://172.31.255.7:3000');
    // 172.32.x.x is NOT a private IP but must also pass through (no rewrite).
    expect(resolveApiBaseUrl('http://172.32.1.1:3000'), 'http://172.32.1.1:3000');
    expect(resolveApiBaseUrl('http://10.0.2.2:3000'), 'http://10.0.2.2:3000');
  });

  test('resolveApiBaseUrl — tunnel/prod URLs + trailing slash', () {
    expect(resolveApiBaseUrl('https://abc.trycloudflare.com'),
        'https://abc.trycloudflare.com');
    expect(resolveApiBaseUrl('https://abc.trycloudflare.com/'),
        'https://abc.trycloudflare.com');
    expect(resolveApiBaseUrl('https://api.example.com'),
        'https://api.example.com');
  });

  test('resolveApiBaseUrl — empty passes through (fail-fast upstream)', () {
    expect(resolveApiBaseUrl(''), '');
  });
}

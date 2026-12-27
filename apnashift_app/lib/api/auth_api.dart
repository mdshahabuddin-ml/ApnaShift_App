import 'api_client.dart';
import '../models/app_user.dart';

/// POST/PATCH /api/auth/* — register, login, me, password reset (no OTP).
class AuthApi {
  final ApiClient _api;
  AuthApi(this._api);

  Future<({String token, AppUser user})> register({
    required String name,
    required String phone,
    required String password,
    String? email,
    List<Map<String, String>>? securityQuestions,
  }) async {
    final body = <String, dynamic>{
      'name': name,
      'phone': phone,
      'password': password,
    };
    if (email != null && email.trim().isNotEmpty) body['email'] = email.trim();
    if (securityQuestions != null && securityQuestions.length == 2) {
      body['security_questions'] = securityQuestions;
    }
    final d = await _api.post('/api/auth/register', body: body);
    return (token: (d['token'] ?? '').toString(), user: AppUser.fromJson(d['user'] as Map<String, dynamic>));
  }

  Future<({String token, AppUser user})> login({required String phone, required String password}) async {
    final d = await _api.post('/api/auth/login', body: {'phone': phone, 'password': password});
    return (token: (d['token'] ?? '').toString(), user: AppUser.fromJson(d['user'] as Map<String, dynamic>));
  }

  Future<AppUser> me() async {
    final d = await _api.get('/api/auth/me');
    return AppUser.fromJson(d['user'] as Map<String, dynamic>);
  }

  Future<void> updateEmail(String email) async {
    await _api.patch('/api/auth/me', body: {'email': email});
  }
}

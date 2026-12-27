import 'package:flutter/material.dart';
import '../auth/driver_session.dart';
import '../settings/app_settings.dart';
import '../theme/app_theme.dart';
import '../util/user_error.dart';
import '../widgets/app_scaffold.dart';
import '../widgets/password_reset_panel.dart';
import 'driver_home.dart';
import 'driver_register_screen.dart';

/// Driver login — phone + password, forgot password via security questions /
/// email link (NO OTP). Only role=driver enters; others get wrong_role.
class DriverLoginScreen extends StatefulWidget {
  final DriverSession session;
  final AppSettings settings;
  const DriverLoginScreen(
      {super.key, required this.session, required this.settings});

  @override
  State<DriverLoginScreen> createState() => _DriverLoginScreenState();
}

String _friendly(String code) {
  switch (code) {
    case 'invalid_credentials':
      return 'Incorrect phone number or password.';
    case 'validation_failed':
      return 'Enter a 10-digit mobile number (starting with 6-9) and a password.';
    case 'too_many_attempts':
      return 'Too many attempts — try again in 15 minutes.';
    case 'wrong_role':
      return 'This number does not belong to a driver — a customer/admin number will not work here.';
    case 'driver_unverified':
      return 'Your application is still PENDING — the admin will verify it.';
    case 'driver_inactive':
      return 'Account deactivated — contact support.';
    case 'network_error':
      return networkErrorMessage();
    case 'api_base_url_missing':
      return apiBaseUrlMissingMessage();
    default:
      return unknownErrorMessage(code, fallback: 'Login failed. Try again.');
  }
}

class _DriverLoginScreenState extends State<DriverLoginScreen> {
  final _phone = TextEditingController();
  final _pass = TextEditingController();
  String? _error;
  bool _busy = false;
  bool _resetMode = false;

  @override
  void dispose() {
    _phone.dispose();
    _pass.dispose();
    super.dispose();
  }

  Future<void> _go() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    final err = await widget.session
        .login(phone: _phone.text.trim(), password: _pass.text);
    if (!mounted) return;
    setState(() => _busy = false);
    if (err != null) {
      setState(() => _error = _friendly(err));
      return;
    }
    Navigator.of(context).pushReplacement(MaterialPageRoute(
        builder: (_) => DriverHome(
            session: widget.session, settings: widget.settings)));
  }

  void _resetDone() {
    if (!mounted) return;
    setState(() => _resetMode = false);
    ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Password reset — now log in.')));
  }

  @override
  Widget build(BuildContext context) {
    return AppScaffold(
      settings: widget.settings,
      title: 'Driver Login',
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: [
          const Text('Driver',
              style: TextStyle(
                  color: appNavy,
                  fontSize: 26,
                  fontWeight: FontWeight.w800)),
          const Text('Verified drivers only',
              style: TextStyle(color: Colors.grey)),
          const SizedBox(height: 16),
          if (_error != null)
            Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                    color: Colors.red.shade50,
                    borderRadius: BorderRadius.circular(10)),
                child: Text(_error!,
                    style: const TextStyle(color: Colors.red))),
          if (_error != null) const SizedBox(height: 12),
          TextField(
              controller: _phone,
              keyboardType: TextInputType.phone,
              decoration: const InputDecoration(
                  labelText: 'Driver mobile number',
                  border: OutlineInputBorder())),
          const SizedBox(height: 12),
          TextField(
              controller: _pass,
              obscureText: true,
              decoration: const InputDecoration(
                  labelText: 'Password',
                  border: OutlineInputBorder()),
              onSubmitted: (_) => _go()),
          const SizedBox(height: 16),
          ElevatedButton(
              onPressed: _busy ? null : _go,
              child: Text(_busy ? 'Please wait…' : 'Login →')),
          TextButton(
              onPressed: () =>
                  setState(() => _resetMode = !_resetMode),
              child: const Text('Forgot password →')),
          if (_resetMode) ...[
            const SizedBox(height: 8),
            PasswordResetPanel(api: widget.session.api, onDone: _resetDone),
          ],
          TextButton(
              onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => DriverRegisterScreen(
                      session: widget.session,
                      settings: widget.settings))),
              child: const Text('New driver? Register →')),
        ],
      ),
    );
  }
}

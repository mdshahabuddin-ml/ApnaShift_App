import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api/api_client.dart';
import '../util/user_error.dart';

const _navy = Color(0xFF0A2340);
const _yellow = Color(0xFFFFB200);
const _muted = Color(0xFF5B6B82);
const _red = Color(0xFFD93025);

/// Self-service password reset WITHOUT OTP.
/// Steps: phone → choose method (questions | email) → complete form.
/// Success calls [onDone] (parent shows snackbar / closes panel).
class PasswordResetPanel extends StatefulWidget {
  final ApiClient api;
  final VoidCallback onDone;
  const PasswordResetPanel({super.key, required this.api, required this.onDone});

  @override
  State<PasswordResetPanel> createState() => _PasswordResetPanelState();
}

enum _Step { phone, methods, questions, emailSent }

class _PasswordResetPanelState extends State<PasswordResetPanel> {
  final _phone = TextEditingController();
  final _answer1 = TextEditingController();
  final _answer2 = TextEditingController();
  final _newPass = TextEditingController();
  final _token = TextEditingController(); // dev: prefilled from debug link

  _Step _step = _Step.phone;
  bool _busy = false;
  String? _error;
  String? _phoneError;
  List<Map<String, String>> _questions = const [];
  bool _hasQuestions = false;
  bool _hasEmail = false;
  String? _emailMasked;
  String? _devToken;

  @override
  void dispose() {
    _phone.dispose();
    _answer1.dispose();
    _answer2.dispose();
    _newPass.dispose();
    _token.dispose();
    super.dispose();
  }

  String _normalizePhone(String v) {
    var d = v.replaceAll(RegExp(r'\D'), '');
    if (d.length == 12 && d.startsWith('91')) d = d.substring(2);
    if (d.length == 11 && d.startsWith('0')) d = d.substring(1);
    return d;
  }

  bool _validPhone(String d) => RegExp(r'^[6-9][0-9]{9}$').hasMatch(d);

  String _friendly(String code) {
    switch (code) {
      case 'security_questions_not_set':
        return 'No security questions are set for this number. Try email reset instead, or ask support.';
      case 'invalid_answers':
        return 'Those answers don\'t match. Try again.';
      case 'invalid_reset_token':
        return 'This reset link is invalid or expired. Request a new one.';
      case 'reset_unavailable':
        return 'Password reset is temporarily unavailable. Please try again later.';
      case 'validation_failed':
        return 'Check the form fields and try again.';
      case 'too_many_attempts':
        return 'Too many attempts — please try once after 15 minutes.';
      case 'network_error':
        return networkErrorMessage();
      case 'api_base_url_missing':
        return apiBaseUrlMissingMessage();
      default:
        return unknownErrorMessage(code,
            fallback: 'Reset failed. Please try again.');
    }
  }

  Future<void> _loadMethods() async {
    final phone = _normalizePhone(_phone.text);
    if (!_validPhone(phone)) {
      setState(() => _phoneError = 'Enter a 10-digit mobile number (6-9 start).');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
      _phoneError = null;
    });
    try {
      final d = await widget.api.post('/api/auth/reset-methods', body: {'phone': phone});
      if (!mounted) return;
      final hasQ = d['has_security_questions'] == true;
      final hasE = d['has_email'] == true;
      if (!hasQ && !hasE) {
        setState(() {
          _busy = false;
          _error =
              'No recovery method is set for this number. Register with security questions/email, or contact support to reset.';
        });
        return;
      }
      if (hasQ && !hasE) {
        await _startQuestions(phone);
        return;
      }
      if (hasE && !hasQ) {
        await _sendEmail(phone);
        return;
      }
      setState(() {
        _busy = false;
        _hasQuestions = true;
        _hasEmail = true;
        _emailMasked = d['email_masked']?.toString();
        _step = _Step.methods;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly(e.code);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly('network_error');
      });
    }
  }

  Future<void> _startQuestions(String phone) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final d = await widget.api.post('/api/auth/forgot-password',
          body: {'phone': phone, 'method': 'questions'});
      if (!mounted) return;
      final qs = (d['questions'] as List?)
              ?.map((q) => {
                    'key': '${q['key']}',
                    'text': '${q['text']}',
                  })
              .toList() ??
          const [];
      setState(() {
        _busy = false;
        _questions = qs;
        _step = _Step.questions;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly(e.code);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly('network_error');
      });
    }
  }

  Future<void> _sendEmail(String phone) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final d = await widget.api.post('/api/auth/forgot-password',
          body: {'phone': phone, 'method': 'email'});
      if (!mounted) return;
      final devToken = d['debug_reset_token']?.toString();
      setState(() {
        _busy = false;
        _devToken = devToken;
        if (devToken != null) _token.text = devToken;
        _step = _Step.emailSent;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly(e.code);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly('network_error');
      });
    }
  }

  Future<void> _submitQuestions() async {
    if (_newPass.text.length < 8) {
      setState(() => _error = 'New password must be at least 8 characters.');
      return;
    }
    if (_answer1.text.trim().isEmpty || _answer2.text.trim().isEmpty) {
      setState(() => _error = 'Answer both security questions.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.api.post('/api/auth/reset-password', body: {
        'phone': _normalizePhone(_phone.text),
        'method': 'questions',
        'answers': [_answer1.text, _answer2.text],
        'new_password': _newPass.text,
      });
      if (!mounted) return;
      setState(() => _busy = false);
      widget.onDone();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly(e.code);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly('network_error');
      });
    }
  }

  Future<void> _submitEmail() async {
    if (_newPass.text.length < 8) {
      setState(() => _error = 'New password must be at least 8 characters.');
      return;
    }
    final token = _token.text.trim();
    if (token.length != 64) {
      setState(() => _error = 'Enter the 64-character token from the reset link.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.api.post('/api/auth/reset-password', body: {
        'method': 'email',
        'token': token,
        'new_password': _newPass.text,
      });
      if (!mounted) return;
      setState(() => _busy = false);
      widget.onDone();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly(e.code);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _friendly('network_error');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_error != null)
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: const Color(0xFFFDECEA),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: _red),
            ),
            child: Text(_error!,
                style: const TextStyle(
                    color: Color(0xFF7A1F14),
                    fontSize: 13,
                    fontWeight: FontWeight.w600)),
          ),
        if (_error != null) const SizedBox(height: 12),
        if (_step == _Step.phone) ...[
          TextField(
            controller: _phone,
            keyboardType: TextInputType.phone,
            inputFormatters: [
              FilteringTextInputFormatter.allow(RegExp(r'[0-9 ]')),
              LengthLimitingTextInputFormatter(14),
            ],
            decoration: InputDecoration(
              labelText: 'Registered mobile number',
              border: const OutlineInputBorder(),
              errorText: _phoneError,
            ),
          ),
          const SizedBox(height: 8),
          ElevatedButton(
            onPressed: _busy ? null : _loadMethods,
            style: ElevatedButton.styleFrom(
                backgroundColor: _yellow, foregroundColor: _navy),
            child: _busy
                ? const SizedBox(
                    height: 18,
                    width: 18,
                    child: CircularProgressIndicator(strokeWidth: 2, color: _navy))
                : const Text('Continue',
                    style: TextStyle(fontWeight: FontWeight.w800)),
          ),
        ],
        if (_step == _Step.methods) ...[
          const Text('Choose how to reset your password',
              style: TextStyle(fontWeight: FontWeight.w700, color: _navy)),
          const SizedBox(height: 4),
          if (_emailMasked != null)
            Text('Email on file: $_emailMasked',
                style: const TextStyle(color: _muted, fontSize: 12)),
          const SizedBox(height: 10),
          if (_hasQuestions)
            OutlinedButton.icon(
              onPressed: _busy ? null : () => _startQuestions(_normalizePhone(_phone.text)),
              icon: const Icon(Icons.quiz_outlined, size: 18),
              label: const Text('Answer security questions'),
              style: OutlinedButton.styleFrom(foregroundColor: _navy),
            ),
          if (_hasQuestions && _hasEmail) const SizedBox(height: 8),
          if (_hasEmail)
            OutlinedButton.icon(
              onPressed: _busy ? null : () => _sendEmail(_normalizePhone(_phone.text)),
              icon: const Icon(Icons.email_outlined, size: 18),
              label: const Text('Send reset link to email'),
              style: OutlinedButton.styleFrom(foregroundColor: _navy),
            ),
        ],
        if (_step == _Step.questions) ...[
          for (var i = 0; i < _questions.length; i++) ...[
            Text(_questions[i]['text'] ?? '',
                style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13, color: _navy)),
            const SizedBox(height: 6),
            TextField(
              controller: i == 0 ? _answer1 : _answer2,
              textCapitalization: TextCapitalization.sentences,
              decoration: const InputDecoration(
                labelText: 'Your answer',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
          ],
          TextField(
            controller: _newPass,
            obscureText: true,
            decoration: const InputDecoration(
              labelText: 'New password (8+)',
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 8),
          ElevatedButton(
            onPressed: _busy ? null : _submitQuestions,
            style: ElevatedButton.styleFrom(
                backgroundColor: _yellow, foregroundColor: _navy),
            child: _busy
                ? const SizedBox(
                    height: 18,
                    width: 18,
                    child: CircularProgressIndicator(strokeWidth: 2, color: _navy))
                : const Text('Reset password',
                    style: TextStyle(fontWeight: FontWeight.w800)),
          ),
        ],
        if (_step == _Step.emailSent) ...[
          if (_devToken == null) ...[
            const Icon(Icons.mark_email_read_outlined, size: 40, color: _navy),
            const SizedBox(height: 8),
            const Text(
              'If this number has an email on file, a reset link has been sent. Open it to choose a new password.',
              textAlign: TextAlign.center,
              style: TextStyle(color: _muted, fontSize: 13),
            ),
          ] else ...[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: const Color(0xFFFFF8E1),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: _yellow),
              ),
              child: const Text(
                'Dev mode: reset link received. Continue below to set a new password.',
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _token,
              decoration: const InputDecoration(
                labelText: 'Reset token (from link)',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _newPass,
              obscureText: true,
              decoration: const InputDecoration(
                labelText: 'New password (8+)',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 8),
            ElevatedButton(
              onPressed: _busy ? null : _submitEmail,
              style: ElevatedButton.styleFrom(
                  backgroundColor: _yellow, foregroundColor: _navy),
              child: _busy
                  ? const SizedBox(
                      height: 18,
                      width: 18,
                      child:
                          CircularProgressIndicator(strokeWidth: 2, color: _navy))
                  : const Text('Reset password',
                      style: TextStyle(fontWeight: FontWeight.w800)),
            ),
          ],
        ],
      ],
    );
  }
}

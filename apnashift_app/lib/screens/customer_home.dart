import 'package:flutter/material.dart';
import '../auth/session.dart';
import '../settings/app_settings.dart';
import '../widgets/app_scaffold.dart';
import 'bookings_screen.dart';
import 'create_booking_screen.dart';
import 'enterprise_screen.dart';
import 'help_screen.dart';
import 'legal_screen.dart';
import 'login_screen.dart' show navy, yellow;
import 'notifications_screen.dart';

/// Logged-in customer shell — bottom tabs: Book | My Bookings | Alerts | Account.
/// Preserves BookingsScreen (list) + Session gate from main.dart.
class CustomerHome extends StatefulWidget {
  final Session session;
  final AppSettings settings;
  const CustomerHome(
      {super.key, required this.session, required this.settings});

  @override
  State<CustomerHome> createState() => _CustomerHomeState();
}

class _CustomerHomeState extends State<CustomerHome> {
  int _tab = 1;

  @override
  Widget build(BuildContext context) {
    final pages = [
      CreateBookingScreen(
          session: widget.session, settings: widget.settings),
      BookingsScreen(
          session: widget.session,
          settings: widget.settings,
          active: _tab == 1),
      NotificationsScreen(
          session: widget.session, settings: widget.settings),
      _AccountTab(session: widget.session, settings: widget.settings),
    ];
    return Scaffold(
      body: IndexedStack(index: _tab, children: pages),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tab,
        onDestinationSelected: (i) => setState(() => _tab = i),
        destinations: const [
          NavigationDestination(
              icon: Icon(Icons.add_box), label: 'Book'),
          NavigationDestination(
              icon: Icon(Icons.list_alt), label: 'My Bookings'),
          NavigationDestination(
              icon: Icon(Icons.notifications), label: 'Alerts'),
          NavigationDestination(
              icon: Icon(Icons.person), label: 'Account'),
        ],
      ),
    );
  }
}

class _AccountTab extends StatefulWidget {
  final Session session;
  final AppSettings settings;
  const _AccountTab({required this.session, required this.settings});

  @override
  State<_AccountTab> createState() => _AccountTabState();
}

class _AccountTabState extends State<_AccountTab> {
  late final TextEditingController _email;
  bool _savingEmail = false;

  @override
  void initState() {
    super.initState();
    _email = TextEditingController(text: widget.session.user?.email ?? '');
  }

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Future<void> _saveEmail() async {
    final v = _email.text.trim();
    if (v.isNotEmpty && !RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(v)) {
      ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Enter a valid email address.')));
      return;
    }
    if (v.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
          content: Text('Email cannot be empty — enter an address or keep the current one.')));
      return;
    }
    setState(() => _savingEmail = true);
    try {
      await widget.session.auth.updateEmail(v);
      await widget.session.refreshUser();
      if (!mounted) return;
      setState(() => _savingEmail = false);
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('Email saved.')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _savingEmail = false);
      final msg = e.toString().contains('email_taken')
          ? 'That email is already used by another account.'
          : 'Could not save email. Check your connection and try again.';
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(msg)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final u = widget.session.user;
    final settings = widget.settings;
    final session = widget.session;
    return AppScaffold(
      settings: settings,
      title: 'Account',
      actions: [
        IconButton(
            tooltip: 'Logout',
            icon: const Icon(Icons.logout),
            onPressed: () => session.logout()),
      ],
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: ListTile(
              leading: const Icon(Icons.person, size: 40),
              title: Text(u?.name ?? '—',
                  style: const TextStyle(fontWeight: FontWeight.w800)),
              subtitle: Text('${u?.phone ?? '—'}\nRole: ${u?.role ?? '—'}'),
              isThreeLine: true,
            ),
          ),
          const SizedBox(height: 8),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Email (for password reset links)',
                      style: TextStyle(fontWeight: FontWeight.w800)),
                  const SizedBox(height: 4),
                  const Text(
                    'Optional — add or change the email where we send password reset links.',
                    style: TextStyle(color: Color(0xFF5B6B82), fontSize: 12),
                  ),
                  const SizedBox(height: 8),
                  Row(children: [
                    Expanded(
                      child: TextField(
                        controller: _email,
                        keyboardType: TextInputType.emailAddress,
                        autocorrect: false,
                        decoration: const InputDecoration(
                          hintText: 'you@example.com',
                          border: OutlineInputBorder(),
                          isDense: true,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    ElevatedButton(
                      onPressed: _savingEmail ? null : _saveEmail,
                      style: ElevatedButton.styleFrom(
                          backgroundColor: yellow, foregroundColor: navy),
                      child: _savingEmail
                          ? const SizedBox(
                              height: 16,
                              width: 16,
                              child: CircularProgressIndicator(strokeWidth: 2))
                          : const Text('Save'),
                    ),
                  ]),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('Preferences (website parity)',
                        style: TextStyle(fontWeight: FontWeight.w800)),
                    const SizedBox(height: 8),
                    Row(children: [
                      const Text('Language: '),
                      TextButton(
                          onPressed: () => settings.setLang('en'),
                          child: Text(
                              'English ${settings.lang == 'en' ? '✓' : ''}')),
                      TextButton(
                          onPressed: () => settings.setLang('hi'),
                          child: Text(
                              'हिन्दी ${settings.lang == 'hi' ? '✓' : ''}')),
                    ]),
                    Row(children: [
                      const Text('Theme: '),
                      TextButton(
                          onPressed: () => settings.setTheme('light'),
                          child: const Text('☀')),
                      TextButton(
                          onPressed: () => settings.setTheme('dark'),
                          child: const Text('☾')),
                      TextButton(
                          onPressed: () => settings.setTheme('system'),
                          child: const Text('◐')),
                    ]),
                    Row(children: [
                      const Text('Text: '),
                      TextButton(
                          onPressed: () => settings.bumpText(-1),
                          child: const Text('A-')),
                      TextButton(
                          onPressed: () => settings.resetText(),
                          child: const Text('A')),
                      TextButton(
                          onPressed: () => settings.bumpText(1),
                          child: const Text('A+')),
                    ]),
                  ]),
            ),
          ),
          const SizedBox(height: 8),
          ElevatedButton(
              onPressed: () => session.logout(),
              child: const Text('Logout →')),
          const SizedBox(height: 8),
          Wrap(spacing: 8, children: [
            TextButton(
                onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute(
                        builder: (_) => EnterpriseScreen(
                            settings: settings))),
                child: const Text('Enterprise →')),
            TextButton(
                onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute(
                        builder: (_) =>
                            HelpScreen(settings: settings))),
                child: const Text('Help →')),
            TextButton(
                onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute(
                        builder: (_) => LegalScreen(
                            settings: settings,
                            page: LegalPage.privacy))),
                child: const Text('Privacy')),
            TextButton(
                onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute(
                        builder: (_) => LegalScreen(
                            settings: settings,
                            page: LegalPage.terms))),
                child: const Text('Terms')),
          ]),
          const SizedBox(height: 4),
          const Text('support@apnashift.in',
              style: TextStyle(color: Colors.grey, fontSize: 12)),
        ],
      ),
    );
  }
}

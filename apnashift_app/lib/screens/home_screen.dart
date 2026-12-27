import 'package:flutter/material.dart';
import '../auth/session.dart';
import '../screens/bookings_screen.dart';
import '../settings/app_settings.dart';
import '../theme/app_theme.dart';
import '../widgets/app_scaffold.dart';
import '../screens/customer_home.dart';

class HomeScreen extends StatelessWidget {
  final Session session;
  final AppSettings settings;
  final VoidCallback onBook;
  final VoidCallback onLogin;
  final VoidCallback onDriverJoin;
  final VoidCallback onDriverLogin;
  final VoidCallback onEnterprise;
  final VoidCallback onHelp;
  final VoidCallback? onAdmin;

  const HomeScreen({
    super.key,
    required this.session,
    required this.settings,
    required this.onBook,
    required this.onLogin,
    required this.onDriverJoin,
    required this.onDriverLogin,
    required this.onEnterprise,
    required this.onHelp,
    this.onAdmin,
  });

  @override
  Widget build(BuildContext context) {
    final delta = settings.textDelta;

    return AppScaffold(
      settings: settings,
      title: 'ApnaShift',
      body: SingleChildScrollView(
        padding: EdgeInsets.zero,
        child: Column(
          children: [
            // =====================================================
            // A. Top Navigation Header
            // =====================================================
            Container(
              color: appNavy,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                child: Row(
                  children: [
                    // ApnaShift logo + brand name
                    const Text(
                      'ApnaShift',
                      style: TextStyle(
                        color: Colors.white,
                        fontSize: 24,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    const Spacer(),
                    // Subtitle: On-Demand City Moving
                    const Text(
                      'On-Demand City Moving',
                      style: TextStyle(
                        color: Colors.white70,
                        fontSize: 12,
                      ),
                    ),
                    const Spacer(),
                    // Language selector (EN/हिं) — wired to real settings
                    _LangMenu(settings: settings),
                    const SizedBox(width: 8),
                    // Notification icon
                    const Icon(Icons.notifications, color: Colors.white),
                    const SizedBox(width: 8),
                    // Hamburger menu
                    const Icon(Icons.menu, color: Colors.white),
                  ],
                ),
              ),
            ),

            // =====================================================
            // B. Hero Banner
            // =====================================================
            Container(
              decoration: BoxDecoration(
                gradient: const LinearGradient(
                  colors: [appNavy, appDeepBlue, appNavy],
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                ),
                borderRadius: const BorderRadius.vertical(
                  bottom: Radius.circular(20),
                ),
              ),
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const SizedBox(height: 12),
                    Text(
                      'Move Smarter in Your City',
                      style: TextStyle(
                        color: Colors.white,
                        fontSize: 32 + delta,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Text(
                      'On-demand shifting with transparent pricing, verified drivers, and live tracking.',
                      style: TextStyle(
                        color: Colors.white70,
                        fontSize: 14 + delta * 0.5,
                      ),
                    ),
                    const SizedBox(height: 24),
                    Wrap(
                      spacing: 12,
                      runSpacing: 12,
                      children: const [
                        _HeroFeatureIcon(
                          icon: Icons.verified_user,
                          label: 'Verified Drivers',
                          subtitle: 'Trusted & background-checked',
                        ),
                        _HeroFeatureIcon(
                          icon: Icons.payment,
                          label: 'Transparent Pricing',
                          subtitle: 'No hidden charges',
                        ),
                        _HeroFeatureIcon(
                          icon: Icons.remove_red_eye,
                          label: 'Live Tracking',
                          subtitle: 'Real-time trip tracking',
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    Row(
                      children: [
                        Expanded(
                          child: ElevatedButton(
                            onPressed: onBook,
                            style: ElevatedButton.styleFrom(
                              backgroundColor: appAccentYellow,
                              foregroundColor: appNavy,
                              padding: const EdgeInsets.symmetric(vertical: 14),
                              textStyle: const TextStyle(
                                fontWeight: FontWeight.w800,
                                fontSize: 16,
                              ),
                            ),
                            child: const Text('Book Now →',
                                style: TextStyle(
                                    fontWeight: FontWeight.w800, fontSize: 16)),
                          ),
                        ),
                        const SizedBox(width: 8),
                        OutlinedButton(
                          onPressed: onLogin,
                          style: OutlinedButton.styleFrom(
                            foregroundColor: Colors.white,
                            side: const BorderSide(color: Colors.white38),
                            padding: const EdgeInsets.symmetric(vertical: 14),
                          ),
                          child: const Text('Login',
                              style: TextStyle(
                                  fontWeight: FontWeight.w700, fontSize: 16)),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 16),

            // =====================================================
            // C. Vehicle Selection
            // =====================================================
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Choose Your Vehicle',
                    style: TextStyle(
                      fontSize: 22 + delta,
                      fontWeight: FontWeight.w800,
                      color: appPrimaryText,
                    ),
                  ),
                  const SizedBox(height: 8),
                  LayoutBuilder(
                    builder: (context, constraints) {
      final crossAxisCount =
          constraints.maxWidth < 360 ? 1 : constraints.maxWidth < 400 ? 2 : 3;
      final mainAxisSpacing =
          constraints.maxWidth < 360 ? 6.0 : 10.0;
      final crossAxisSpacing =
          constraints.maxWidth < 360 ? 6.0 : 10.0;
      final childAspectRatio =
          constraints.maxWidth < 300 ? 1.3 : 1.7;
      return GridView.count(
        crossAxisCount: crossAxisCount,
        shrinkWrap: true,
        physics: const NeverScrollableScrollPhysics(),
        mainAxisSpacing: mainAxisSpacing,
        crossAxisSpacing: crossAxisSpacing,
        childAspectRatio: childAspectRatio,
        children: const [
          _VehicleCard(
            icon: Icons.local_shipping,
            label: 'Mini Truck',
            description: 'For medium goods',
          ),
          _VehicleCard(
            icon: Icons.fire_truck,
            label: 'Pickup',
            description: 'For quick moves',
          ),
          _VehicleCard(
            icon: Icons.agriculture,
            label: 'Mini Tractor',
            description: 'For heavy loads',
          ),
          _VehicleCard(
            icon: Icons.two_wheeler,
            label: 'Motorbike',
            description: 'For small and urgent items',
          ),
        ],
      );
    },
                  ),
                  const SizedBox(height: 24),
                ],
              ),
            ),

            // =====================================================
            // D. Quick Services
            // =====================================================
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: const [
                  _QuickServiceCard(
                    icon: Icons.schedule,
                    label: 'Schedule Your Move',
                    color: appPrimaryBlue,
                  ),
                  _QuickServiceCard(
                    icon: Icons.remove_red_eye,
                    label: 'Track Live Trip',
                    color: appSuccessGreen,
                  ),
                ],
              ),
            ),
            const SizedBox(height: 8),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: const [
                  _QuickServiceCard(
                    icon: Icons.security,
                    label: 'Secure Payments',
                    color: appPrimaryBlue,
                  ),
                  _QuickServiceCard(
                    icon: Icons.support_agent,
                    label: '24×7 Support',
                    color: appSuccessGreen,
                  ),
                ],
              ),
            ),
            const SizedBox(height: 24),

            // =====================================================
            // E. Customer and Driver Sections
            // =====================================================
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  // Customer Login card (blue styling)
                  Expanded(
                    child: _CustomerDriverCard(
                      icon: Icons.person_outline,
                      title: 'Customer Login',
                      subtitle: 'Book · Manage · Track',
                      color: appNavy,
                      onTap: onLogin,
                    ),
                  ),
                  const SizedBox(width: 12),
                  // Join as Driver card (green styling)
                  Expanded(
                    child: _CustomerDriverCard(
                      icon: Icons.directions_car,
                      title: 'Join as Driver',
                      subtitle: 'Drive · Earn · Grow',
                      color: appSuccessGreen,
                      onTap: onDriverJoin,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 24),

            // =====================================================
            // F. Why Choose ApnaShift?
            // =====================================================
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Why Choose ApnaShift?',
                    style: TextStyle(
                      fontSize: 22 + delta,
                      fontWeight: FontWeight.w800,
                      color: appPrimaryText,
                    ),
                  ),
                  const SizedBox(height: 12),
                  const _WhyChooseCard(
                    icon: Icons.speed,
                    title: 'Fast Booking in Minutes',
                    description: 'Get on the road in just a few taps.',
                  ),
                  const _WhyChooseCard(
                    icon: Icons.verified_user,
                    title: 'Verified & Trusted Drivers',
                    description: 'All drivers are background-checked and rated.',
                  ),
                  const _WhyChooseCard(
                    icon: Icons.payment,
                    title: 'Fair & Transparent Pricing',
                    description: 'No hidden charges — what you see is what you pay.',
                  ),
                  const _WhyChooseCard(
                    icon: Icons.remove_red_eye,
                    title: 'Real-time Live Tracking',
                    description: 'Track your shift from pickup to delivery.',
                  ),
                ],
              ),
            ),
            const SizedBox(height: 32),
          ],
        ),
      ),
      bottomNav: _BottomNavBar(
        onHome: () {},
        onBookings: () {
          if (!session.loggedIn) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(content: Text('Log in to view bookings')),
            );
          } else {
            Navigator.of(context).push(MaterialPageRoute(
              builder: (_) => BookingsScreen(
                session: session,
                settings: settings,
              ),
            ));
          }
        },
        onBookNow: () => onBook(),
        onTrips: () {
          if (!session.loggedIn) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(content: Text('Log in to view trips')),
            );
          } else {
            Navigator.of(context).push(MaterialPageRoute(
              builder: (_) => BookingsScreen(
                session: session,
                settings: settings,
                active: true,
              ),
            ));
          }
        },
        onProfile: () {
          if (!session.loggedIn) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(content: Text('Log in to view profile')),
            );
          } else {
            Navigator.of(context).push(MaterialPageRoute(
              builder: (_) => CustomerHome(
                session: session,
                settings: settings,
              ),
            ));
          }
        },
      ),
    );
  }
}

// =====================================================
// _VehicleCard
// =====================================================
class _VehicleCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final String description;
  const _VehicleCard({
    required this.icon,
    required this.label,
    required this.description,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      color: Colors.white,
      elevation: 2,
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.all(12),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(icon, color: appNavy, size: 36),
              const SizedBox(height: 8),
              Text(
                label,
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  fontSize: 16,
                ),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 4),
              Text(
                description,
                style: const TextStyle(
                  color: appSecondaryText,
                  fontSize: 11,
                ),
                textAlign: TextAlign.center,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

// =====================================================
// _LangMenu (compact for header)
// =====================================================
class _LangMenu extends StatelessWidget {
  final AppSettings? settings;
  const _LangMenu({this.settings});

  @override
  Widget build(BuildContext context) {
    return PopupMenuButton<String>(
      tooltip: 'Language',
      icon: Text(
        settings?.lang == 'hi' ? 'हिं' : 'EN',
        style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 14),
      ),
      onSelected: (v) {
        if (settings != null) settings!.setLang(v);
      },
      itemBuilder: (c) => [
        PopupMenuItem(
          value: 'en',
          child: Row(
            children: const [Text('English'), SizedBox(width: 4), Icon(Icons.check, color: Colors.white, size: 16)],
          ),
        ),
        PopupMenuItem(
          value: 'hi',
          child: Row(
            children: const [Text('हिन्दी'), SizedBox(width: 4), Icon(Icons.check, color: Colors.white, size: 16)],
          ),
        ),
      ],
    );
  }
}

// =====================================================
// _HeroFeatureIcon
// =====================================================
class _HeroFeatureIcon extends StatelessWidget {
  final IconData icon;
  final String label;
  final String subtitle;
  const _HeroFeatureIcon({
    required this.icon,
    required this.label,
    required this.subtitle,
  });

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Container(
          width: 36,
          height: 36,
          decoration: BoxDecoration(
            color: Colors.white24,
            borderRadius: BorderRadius.circular(9),
          ),
          child: Icon(icon, color: Colors.white, size: 18),
        ),
        const SizedBox(width: 8),
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              label,
              style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 13),
            ),
            Text(
              subtitle,
              style: const TextStyle(color: Colors.white54, fontSize: 10),
            ),
          ],
        ),
      ],
    );
  }
}

// =====================================================
// _QuickServiceCard
// =====================================================
class _QuickServiceCard extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color color;
  const _QuickServiceCard({
    required this.icon,
    required this.label,
    required this.color,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(12),
          boxShadow: [
            BoxShadow(
              color: color.withValues(alpha: 0.15),
              blurRadius: 8,
              offset: const Offset(0, 4),
            ),
          ],
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, color: color, size: 20),
            const SizedBox(width: 6),
            Text(
              label,
              style: TextStyle(
                color: color,
                fontWeight: FontWeight.w700,
                fontSize: 13,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// =====================================================
// _CustomerDriverCard
// =====================================================
class _CustomerDriverCard extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;
  final Color color;
  final VoidCallback onTap;
  const _CustomerDriverCard({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.color,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      color: Colors.white,
      elevation: 2,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(16),
        child: Container(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(
                      color: color.withValues(alpha: 0.1),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Icon(icon, color: color, size: 20),
                  ),
                  const Spacer(),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                title,
                style: TextStyle(
                  color: color,
                  fontWeight: FontWeight.w800,
                  fontSize: 16,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                subtitle,
                style: const TextStyle(color: appSecondaryText, fontSize: 11),
              ),
              // Fixed gap, not Spacer: this card lives in a vertical
              // SingleChildScrollView (unbounded height), where a flex child
              // throws "RenderFlex children have non-zero flex...".
              const SizedBox(height: 12),
              const Icon(Icons.arrow_forward, color: appSecondaryText, size: 20),
            ],
          ),
        ),
      ),
    );
  }
}

// =====================================================
// _WhyChooseCard
// =====================================================
class _WhyChooseCard extends StatelessWidget {
  final IconData icon;
  final String title;
  final String description;
  const _WhyChooseCard({
    required this.icon,
    required this.title,
    required this.description,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          Container(
            width: 24,
            height: 24,
            decoration: BoxDecoration(
              color: appNavy.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(6),
            ),
            child: Icon(icon, color: appNavy, size: 12),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                    fontSize: 13,
                    color: appPrimaryText,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  description,
                  style: const TextStyle(color: appSecondaryText, fontSize: 11),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// =====================================================
// _BottomNavBar
// =====================================================
class _BottomNavBar extends StatelessWidget {
  final VoidCallback onHome;
  final VoidCallback onBookings;
  final VoidCallback onBookNow;
  final VoidCallback onTrips;
  final VoidCallback onProfile;

  const _BottomNavBar({
    required this.onHome,
    required this.onBookings,
    required this.onBookNow,
    required this.onTrips,
    required this.onProfile,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      color: appBackground,
      padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 16),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceEvenly,
        children: [
          _NavItem(
            icon: Icons.home,
            label: 'Home',
            isActive: true,
            onTap: onHome,
            color: appAccentYellow,
          ),
          _NavItem(
            icon: Icons.list_alt,
            label: 'Bookings',
            isActive: false,
            onTap: onBookings,
            color: appPrimaryText,
          ),
          _NavItem(
            icon: Icons.note_add,
            label: 'Book Now',
            isActive: false,
            onTap: onBookNow,
            color: appAccentYellow,
            isProminent: true,
          ),
          _NavItem(
            icon: Icons.local_shipping,
            label: 'Trips',
            isActive: false,
            onTap: onTrips,
            color: appPrimaryText,
          ),
          _NavItem(
            icon: Icons.person,
            label: 'Profile',
            isActive: false,
            onTap: onProfile,
            color: appPrimaryText,
          ),
        ],
      ),
    );
  }
}

// =====================================================
// _NavItem
// =====================================================
class _NavItem extends StatelessWidget {
  final IconData icon;
  final String label;
  final bool isActive;
  final VoidCallback onTap;
  final Color color;
  final bool isProminent;

  const _NavItem({
    required this.icon,
    required this.label,
    required this.isActive,
    required this.onTap,
    required this.color,
    this.isProminent = false,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
        decoration: BoxDecoration(
          border: Border(
            bottom: BorderSide(
              color: isActive ? color : Colors.transparent,
              width: 2,
            ),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, color: isActive ? color : appSecondaryText, size: 20),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                color: isActive ? color : appSecondaryText,
                fontWeight: FontWeight.w700,
                fontSize: 12,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
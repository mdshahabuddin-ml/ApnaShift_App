// CreateBookingScreen — Wave 4 D3/M22 screen-test investment
// (06_PROJECT_REVIEW.md item 19, start = create_booking_screen).
//
// Network nahi chalta: flutter_test ka mock HTTP har request ko non-2xx
// deta hai, isliye initState ka /api/geo/config call deterministic
// `_mapFailed` card banata hai. Address typing se jo debounce Timer
// (500ms _suggest) banta hai, usey pump se flush kiya jata hai — warna
// test "pending timer" se fail hota.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:apnashift_app/auth/session.dart';
import 'package:apnashift_app/auth/token_store.dart';
import 'package:apnashift_app/screens/create_booking_screen.dart';
import 'package:apnashift_app/settings/app_settings.dart';

Future<void> pumpBooking(WidgetTester tester) async {
  await tester.pumpWidget(MaterialApp(
    home: CreateBookingScreen(
      session: Session(store: MemoryTokenStore()),
      settings: AppSettings.test(),
    ),
  ));
  // initState ka geo/config future settle (fail -> _mapFailed setState).
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
}

/// ListView ke andar deep widget ko built + visible karao (tap/enter se
/// pehle warna off-screen children tree me hi nahi hote).
Future<void> reveal(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(
    finder,
    60,
    scrollable: find.byType(Scrollable).first,
    maxScrolls: 80,
  );
  await tester.pumpAndSettle();
}

/// Text type karo aur _suggest ka 500ms debounce + autocomplete future
/// flush karo (mock HTTP non-2xx -> catch, koi suggestion nahi).
Future<void> typeAndSettle(WidgetTester tester, Finder field, String text) async {
  await reveal(tester, field);
  await tester.enterText(field, text);
  await tester.pump(const Duration(milliseconds: 550));
  await tester.pump(const Duration(milliseconds: 50));
}

Future<void> tapEstimate(WidgetTester tester) async {
  final btn = find.text('Get Estimate — See Fare');
  await reveal(tester, btn);
  await tester.tap(btn);
  await tester.pump();
  // _fieldError ListView ke TOP par render hota hai — wapas top par scroll
  // karo warna wahi text tree me hi nahi hoga (off-screen unbuilt).
  await tester.drag(find.byType(Scrollable).first, const Offset(0, 4000));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('renders form shell: title, PIN toggle, catalog zero-state',
      (tester) async {
    await pumpBooking(tester);

    expect(find.text('Book a Vehicle'), findsOneWidget);
    // Map/suggestions mock-HTTP par fail -> fallback card live.
    expect(find.text('Map trouble?'), findsOneWidget);
    expect(find.text('Book Using PIN Code (map unavailable?)'), findsOneWidget);
    // Confirm button + Items card viewport ke neeche — reveal karke assert.
    await reveal(tester, find.text('Confirm Booking →'));
    expect(find.text('Confirm Booking →'), findsOneWidget);
    // Items card viewport ke neeche — reveal karke assert.
    await reveal(tester, find.text('Items to Shift *'));
    expect(find.text('Items to Shift *'), findsOneWidget);
    await reveal(tester, find.text('0 items — add at least one.'));
    expect(find.text('0 items — add at least one.'), findsOneWidget);
  });

  testWidgets('item stepper: Bed +1 -> 1 item selected; -1 back to zero',
      (tester) async {
    await pumpBooking(tester);

    final bed = find.text('Bed');
    await reveal(tester, bed);
    final bedRow = find.ancestor(of: bed, matching: find.byType(Row)).first;

    await tester.tap(
        find.descendant(of: bedRow, matching: find.byIcon(Icons.add_circle_outline)));
    await tester.pump();
    expect(find.text('1 item selected.'), findsOneWidget);
    expect(
        find.descendant(of: bedRow, matching: find.text('1')), findsOneWidget);

    await tester.tap(
        find.descendant(of: bedRow, matching: find.byIcon(Icons.remove_circle_outline)));
    await tester.pump();
    expect(find.text('0 items — add at least one.'), findsOneWidget);
  });

  testWidgets('PIN fallback: estimate validation cascade (addr -> PIN -> items)',
      (tester) async {
    await pumpBooking(tester);

    await tester.tap(find.text('Book Using PIN Code (map unavailable?)'));
    await tester.pump();
    expect(find.text('PIN Code fallback'), findsOneWidget);

    // 1. Pickup address khali.
    await tapEstimate(tester);
    expect(find.text('Pickup address must be at least 3 characters.'),
        findsOneWidget);

    // 2. Pickup filled, drop khali.
    await typeAndSettle(
        tester, find.widgetWithText(TextField, 'Pickup address *'),
        'Hanumanganj Main Road, Indore');
    await tapEstimate(tester);
    expect(find.text('Drop address must be at least 3 characters.'),
        findsOneWidget);

    // 3. Dono address filled, PIN khali (pinMode on).
    await typeAndSettle(
        tester, find.widgetWithText(TextField, 'Drop address *'),
        'Vijay Nagar Square, Indore');
    await tapEstimate(tester);
    expect(
        find.text(
            'Pickup PIN is invalid — enter a 6-digit Indian PIN (starting with 1-9).'),
        findsOneWidget);

    // 4. Leading zero wala PIN reject (kPinRe: ^[1-9][0-9]{5}$).
    await typeAndSettle(
        tester, find.widgetWithText(TextField, 'Pickup PIN *'), '012345');
    await tapEstimate(tester);
    expect(
        find.text(
            'Pickup PIN is invalid — enter a 6-digit Indian PIN (starting with 1-9).'),
        findsOneWidget);

    // 5. Pickup PIN valid -> ab drop PIN maanga jata hai.
    await typeAndSettle(
        tester, find.widgetWithText(TextField, 'Pickup PIN *'), '452001');
    await tapEstimate(tester);
    expect(
        find.text(
            'Drop PIN is invalid — enter a 6-digit Indian PIN (starting with 1-9).'),
        findsOneWidget);

    // 6. Dono PIN valid -> ab mandatory items.
    await typeAndSettle(
        tester, find.widgetWithText(TextField, 'Drop PIN *'), '452001');
    await tapEstimate(tester);
    expect(
        find.text(
            'Add at least one item (e.g. 1 Bed, 2 Boxes) — Items to Shift is mandatory.'),
        findsOneWidget);

    // 7. Item add karke zero-state clear.
    final bed = find.text('Bed');
    await reveal(tester, bed);
    final bedRow = find.ancestor(of: bed, matching: find.byType(Row)).first;
    await tester.tap(
        find.descendant(of: bedRow, matching: find.byIcon(Icons.add_circle_outline)));
    await tester.pump();
    expect(find.text('1 item selected.'), findsOneWidget);
  });

  test('kPinRe sirf 6-digit Indian PIN accept karta hai (pehla 1-9)',
      () {
    expect(CreateBookingScreen.kPinRe.hasMatch('452001'), isTrue);
    expect(CreateBookingScreen.kPinRe.hasMatch('123456'), isTrue);
    expect(CreateBookingScreen.kPinRe.hasMatch('012345'), isFalse); // leading 0
    expect(CreateBookingScreen.kPinRe.hasMatch('12345'), isFalse); // 5 digit
    expect(CreateBookingScreen.kPinRe.hasMatch('1234567'), isFalse); // 7 digit
    expect(CreateBookingScreen.kPinRe.hasMatch('12345a'), isFalse); // alpha
    expect(CreateBookingScreen.kPinRe.hasMatch(''), isFalse);
  });
}

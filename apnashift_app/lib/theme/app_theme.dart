import 'package:flutter/material.dart';

// Website parity branding (index.html / theme.js):
// navy #0A2340 header/footer, yellow #FFB200 primary CTA.
// Design system branding (mobile UI redesign):
// Primary Navy: #062B55, Deep Blue: #003B78, Primary Blue: #0759D1
// Accent Yellow: #FFBF00, Background: #F5F8FC, Card: #FFFFFF
// Primary Text: #101828, Secondary Text: #667085, Border: #E4EAF2
// Success Green: #159957
const Color appNavy = Color(0xFF062B55);
const Color appDeepBlue = Color(0xFF003B78);
const Color appPrimaryBlue = Color(0xFF0759D1);
const Color appAccentYellow = Color(0xFFFFBF00);
const Color appBackground = Color(0xFFF5F8FC);
const Color appCardBg = Color(0xFFFFFFFF);
const Color appPrimaryText = Color(0xFF101828);
const Color appSecondaryText = Color(0xFF667085);
const Color appSuccessGreen = Color(0xFF159957);
const Color appBorder = Color(0xFFE4EAF2);
const Color appDarkBg = Color(0xFF0B1526);
const Color appDarkCard = Color(0xFF111F36);

ThemeData buildLightTheme(double textDeltaPx) {
  final base = ThemeData(
    colorScheme: ColorScheme.fromSeed(seedColor: appNavy).copyWith(
      secondary: appAccentYellow,
      primary: appNavy,
    ),
    useMaterial3: true,
    scaffoldBackgroundColor: appBackground,
  );
  return base.copyWith(
    appBarTheme: const AppBarTheme(
      backgroundColor: appNavy,
      foregroundColor: Colors.white,
    ),
    elevatedButtonTheme: ElevatedButtonThemeData(
      style: ElevatedButton.styleFrom(
        backgroundColor: appAccentYellow,
        foregroundColor: appNavy,
        textStyle: TextStyle(
          fontWeight: FontWeight.w800,
          fontSize: 16 + textDeltaPx,
        ),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: appNavy,
        side: BorderSide(color: appBorder),
        textStyle: const TextStyle(
          fontWeight: FontWeight.w700,
          fontSize: 14,
        ),
      ),
    ),
  );
}

ThemeData buildDarkTheme(double textDeltaPx) {
  final base = ThemeData.dark(useMaterial3: true);
  return base.copyWith(
    colorScheme: ColorScheme.fromSeed(
      seedColor: appNavy,
      brightness: Brightness.dark,
    ).copyWith(secondary: appAccentYellow, primary: appDeepBlue),
    scaffoldBackgroundColor: appDarkBg,
    cardColor: appDarkCard,
    appBarTheme: const AppBarTheme(
      backgroundColor: appNavy,
      foregroundColor: Colors.white,
    ),
    elevatedButtonTheme: ElevatedButtonThemeData(
      style: ElevatedButton.styleFrom(
        backgroundColor: appAccentYellow,
        foregroundColor: appNavy,
        textStyle: TextStyle(
          fontWeight: FontWeight.w800,
          fontSize: 16 + textDeltaPx,
        ),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: appPrimaryBlue,
        side: BorderSide(color: appBorder),
        textStyle: const TextStyle(
          fontWeight: FontWeight.w700,
          fontSize: 14,
        ),
      ),
    ),
  );
}

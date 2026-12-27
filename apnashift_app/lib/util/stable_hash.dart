/// Platform-stable 64-bit-wide hash (hex) for idempotency keys.
///
/// Why not plain 64-bit FNV-1a: on Flutter web, Dart ints are JS doubles, so
/// 64-bit literals don't compile and 64-bit multiplies don't wrap. This uses
/// two 32-bit FNV-1a passes (forward + reverse code units), with the
/// multiply-by-prime done as shifts/adds and masked to 32 bits, so Android/
/// iOS/desktop (VM) and web produce the exact same output.
String stableHash64Hex(String input) {
  final units = input.codeUnits;
  final a = _fnv1a32(units);
  final b = _fnv1a32(units.reversed);
  return a.toRadixString(16).padLeft(8, '0') +
      b.toRadixString(16).padLeft(8, '0');
}

const int _mask32 = 0xFFFFFFFF;

int _fnv1a32(Iterable<int> units) {
  var h = 0x811c9dc5; // FNV-1a 32-bit offset basis
  for (final u in units) {
    h = (h ^ u) & _mask32;
    // h * 16777619 (0x01000193 = 2^24 + 2^8 + 2^7 + 2^4 + 2^1 + 2^0),
    // each term reduced mod 2^32 so no step exceeds JS safe-integer range.
    h = (h +
            ((h << 1) & _mask32) +
            ((h << 4) & _mask32) +
            ((h << 7) & _mask32) +
            ((h << 8) & _mask32) +
            ((h << 24) & _mask32)) &
        _mask32;
  }
  return h;
}

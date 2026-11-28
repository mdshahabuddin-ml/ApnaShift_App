import 'package:flutter_test/flutter_test.dart';

import 'package:apnashift_app/util/stable_hash.dart';

void main() {
  test('matches standard FNV-1a 32-bit vectors (forward half)', () {
    // Known FNV-1a 32 values: "" -> 811c9dc5, "a" -> e40c292c,
    // "foobar" -> bf9cf968.
    expect(stableHash64Hex('').substring(0, 8), '811c9dc5');
    expect(stableHash64Hex('a').substring(0, 8), 'e40c292c');
    expect(stableHash64Hex('foobar').substring(0, 8), 'bf9cf968');
  });

  test('deterministic, 16 hex chars, backend key-format safe', () {
    const p = 'sess|addr|28.6|77.2|pickup|small|0|3|false|true|cash';
    final h = stableHash64Hex(p);
    expect(h, stableHash64Hex(p));
    expect(h.length, 16);
    expect(RegExp(r'^[A-Za-z0-9_-]{1,64}$').hasMatch('flt-$h'), isTrue);
  });

  test('any field change gives a new key', () {
    expect(stableHash64Hex('a|b|c'), isNot(stableHash64Hex('a|b|d')));
    expect(stableHash64Hex('ab'), isNot(stableHash64Hex('ba')));
  });
}

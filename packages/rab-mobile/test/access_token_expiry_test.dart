import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';

import 'package:rab_staff/core/api/api_client.dart';

/// F9: the realtime handover's scheduling hint. Never a validity check: the
/// server alone decides whether a token is good.
String _part(Object value) =>
    base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');

String _token(Object payload) =>
    '${_part({'alg': 'HS256', 'typ': 'JWT'})}.${_part(payload)}.c2ln';

void main() {
  test('reads exp and iat (unpadded base64url)', () {
    final expiry = AccessTokenExpiry.read(
      _token({'sub': 'u', 'iat': 1798416000, 'exp': 1798416900}),
    )!;
    expect(
      expiry.expiresAt,
      DateTime.fromMillisecondsSinceEpoch(1798416900000, isUtc: true),
    );
    expect(expiry.lifetime, const Duration(minutes: 15));
  });

  test('a longer lifetime (e.g. 30 min) is read from the token, not assumed', () {
    final expiry = AccessTokenExpiry.read(
      _token({'iat': 1798416000, 'exp': 1798417800}),
    )!;
    expect(expiry.lifetime, const Duration(minutes: 30));
  });

  test('no iat, or an iat after exp: lifetime zero (the caller uses its default)', () {
    expect(
      AccessTokenExpiry.read(_token({'exp': 1798416900}))!.lifetime,
      Duration.zero,
    );
    expect(
      AccessTokenExpiry.read(_token({'iat': 1798416901, 'exp': 1798416900}))!
          .lifetime,
      Duration.zero,
    );
  });

  test('anything that is not a three-part token with a numeric exp is null', () {
    for (final bad in <String?>[
      null,
      '',
      'tok-a',
      'a.b',
      'a.b.c.d',
      'x.!!!.y',
      '${_part({'alg': 'none'})}.${base64Url.encode(utf8.encode('not json'))}.s',
      _token(['exp', 1]),
      _token({'iat': 1}),
      _token({'exp': '1798416900'}),
      _token({'exp': 1e300}),
      'a.${'b' * 9000}.c',
    ]) {
      expect(AccessTokenExpiry.read(bad), isNull, reason: '$bad');
    }
  });
}

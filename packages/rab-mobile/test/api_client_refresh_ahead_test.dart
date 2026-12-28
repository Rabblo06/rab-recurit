import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:rab_staff/core/api/api_client.dart';

import 'support/biometric_test_support.dart';

/// F9: `ApiClient.refreshAccessTokenAhead`, the realtime handover's refresh.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Map<String, String> store;
  late int refreshCalls;
  late ApiClient api;
  var expiredCalls = 0;

  setUp(() {
    store = {};
    stubSecureStorageChannel(store);
    refreshCalls = 0;
    expiredCalls = 0;
    api = ApiClient(
      httpClient: MockClient((request) async {
        if (request.url.path.endsWith('/auth/refresh')) {
          refreshCalls++;
          return http.Response(
            jsonEncode({'accessToken': 'tok-r$refreshCalls', 'refreshToken': 'ref-r$refreshCalls'}),
            200,
          );
        }
        return http.Response('[]', 200);
      }),
    )..onSessionExpired = () => expiredCalls++;
  });
  tearDown(clearSecureStorageChannel);

  final farFuture = DateTime.utc(2100);

  test('refreshes once through the shared path and stores the new tokens', () async {
    await api.storeTokens('tok-a', 'ref-a');
    await api.refreshAccessTokenAhead(streamTokenExpiresAt: farFuture);
    expect(refreshCalls, 1);
    expect(store['rab.accessToken'], 'tok-r1');
    expect(store['rab.refreshToken'], 'ref-r1');
  });

  test(
    'CF-36 (review L-1): an account signed out and replaced before the refresh is never refreshed or cleared',
    () async {
      await api.storeTokens('tok-a', 'ref-a');
      // Started under account A; A signs out and B signs in while the stored token is being read.
      // The expectation is attached at once: the refusal may land before the sign-in below finishes.
      final refused = expectLater(
        api.refreshAccessTokenAhead(streamTokenExpiresAt: farFuture),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'statusCode', 401)),
      );
      await api.clearTokens();
      await api.storeTokens('tok-b', 'ref-b');
      await refused;
      expect(refreshCalls, 0, reason: "B's refresh token was never presented for A's handover");
      expect(store['rab.accessToken'], 'tok-b');
      expect(store['rab.refreshToken'], 'ref-b');
      expect(expiredCalls, 0, reason: 'B stays signed in');
    },
  );

  test('no stored token: 401, no refresh', () async {
    await expectLater(
      api.refreshAccessTokenAhead(streamTokenExpiresAt: farFuture),
      throwsA(isA<ApiException>().having((e) => e.statusCode, 'statusCode', 401)),
    );
    expect(refreshCalls, 0);
  });
}

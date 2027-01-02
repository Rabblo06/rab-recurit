import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:rab_staff/core/api/api_client.dart';

/// CF-36 / CF-19 (October 15 audit): a stale 401 from the previous account must never wipe (or rotate) the next
/// account's session; a hung or failing network must never end the session either.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  late Map<String, String> secureStore;
  final writes = <String>[];

  setUp(() {
    secureStore = {};
    writes.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      final args = call.arguments is Map ? call.arguments as Map : const {};
      switch (call.method) {
        case 'write':
          writes.add(args['key'] as String);
          secureStore[args['key'] as String] = args['value'] as String;
          return null;
        case 'read':
          return secureStore[args['key'] as String];
        case 'delete':
          secureStore.remove(args['key'] as String);
          return null;
        default:
          return null;
      }
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, null);
  });

  test('CF-36: a 401 for account A that arrives after B signed in neither refreshes nor clears B’s session', () async {
    final gate = Completer<void>();
    var refreshCalls = 0;
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/auth/refresh')) {
        refreshCalls++;
        return http.Response('{}', 401);
      }
      await gate.future; // A's request is slow…
      return http.Response(jsonEncode({'message': 'expired'}), 401);
    });
    final api = ApiClient(httpClient: client);
    await api.storeTokens('access-A', 'refresh-A');
    final aRequest = api.get('/shifts');
    // …meanwhile A signs out and B signs in on the same phone.
    await api.clearTokens();
    await api.storeTokens('access-B', 'refresh-B');
    gate.complete();
    await expectLater(aRequest, throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 401)));
    expect(refreshCalls, 0);
    expect(await api.getAccessToken(), 'access-B');
    expect(await api.getRefreshToken(), 'refresh-B');
  });

  group('Q3: a 503 carries the server\'s Retry-After to the poller', () {
    Future<ApiException> failure(int status, Map<String, String> headers) async {
      final client = MockClient((request) async => http.Response(jsonEncode({'code': 'RATE_LIMIT_UNAVAILABLE'}), status, headers: headers));
      final api = ApiClient(httpClient: client);
      await api.storeTokens('access-1', 'refresh-1');
      try {
        await api.get('/offers/mine');
      } on ApiException catch (e) {
        return e;
      }
      fail('expected an ApiException');
    }

    test('503 with Retry-After: 5 → 5 s', () async {
      final e = await failure(503, {'retry-after': '5'});
      expect(e.statusCode, 503);
      expect(e.retryAfter, const Duration(seconds: 5));
      expect(e.code, 'RATE_LIMIT_UNAVAILABLE');
    });

    test('503 with a garbage Retry-After → none (the poller keeps its backoff)', () async {
      expect((await failure(503, {'retry-after': 'soon'})).retryAfter, isNull);
      expect((await failure(503, {'retry-after': ''})).retryAfter, isNull);
    });

    test('503 with a negative or zero Retry-After → the 1 s floor (below any backoff, so ignored in practice)', () async {
      expect((await failure(503, {'retry-after': '-3'})).retryAfter, const Duration(seconds: 1));
      expect((await failure(503, {'retry-after': '0'})).retryAfter, const Duration(seconds: 1));
    });

    test('503 without Retry-After, and other statuses with one → none', () async {
      expect((await failure(503, {})).retryAfter, isNull);
      expect((await failure(500, {'retry-after': '5'})).retryAfter, isNull);
      expect((await failure(502, {'retry-after': '5'})).retryAfter, isNull);
    });

    test('a refresh answered 503 with Retry-After carries it too, and keeps the tokens', () async {
      final client = MockClient((request) async {
        if (request.url.path.endsWith('/auth/refresh')) {
          return http.Response(jsonEncode({'code': 'RATE_LIMIT_UNAVAILABLE'}), 503, headers: {'retry-after': '5'});
        }
        return http.Response('{}', 401);
      });
      final api = ApiClient(httpClient: client);
      await api.storeTokens('access-1', 'refresh-1');
      await expectLater(
        api.get('/offers/mine'),
        throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 503).having((e) => e.retryAfter, 'retryAfter', const Duration(seconds: 5))),
      );
      expect(await api.getRefreshToken(), 'refresh-1');
    });

    test('503 with an HTTP-date Retry-After → the time until that date; a past date → the 1 s floor', () async {
      final soon = HttpDate.format(DateTime.now().toUtc().add(const Duration(seconds: 120)));
      final e = await failure(503, {'retry-after': soon});
      // HTTP-date has 1 s resolution and the clock moves during the test: 119–121 s.
      expect(e.retryAfter!.inSeconds, inInclusiveRange(119, 121));
      expect((await failure(503, {'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT'})).retryAfter, const Duration(seconds: 1));
      expect((await failure(503, {'retry-after': '1.5'})).retryAfter, isNull, reason: 'not delta-seconds, not a date');
    });

    test('P1-C renewal: a refresh answered 503 (seconds or HTTP date) carries the wait, signs nobody out and is sent once', () async {
      for (final header in ['90', HttpDate.format(DateTime.now().toUtc().add(const Duration(seconds: 90)))]) {
        var refreshes = 0;
        final client = MockClient((request) async {
          if (request.url.path.endsWith('/auth/refresh')) {
            refreshes++;
            return http.Response(jsonEncode({'code': 'AUTH_UNAVAILABLE'}), 503, headers: {'retry-after': header});
          }
          return http.Response('{}', 401);
        });
        final api = ApiClient(httpClient: client);
        var expired = 0;
        api.onSessionExpired = () => expired++;
        await api.storeTokens('access-1', 'refresh-1');
        final e = await api.get('/offers/mine').then<ApiException?>((_) => null, onError: (Object e) => e as ApiException);
        expect(e!.statusCode, 503, reason: 'a 503 refresh is "come back later", never a 401 sign-out');
        expect(e.retryAfter!.inSeconds, inInclusiveRange(89, 90));
        expect(refreshes, 1, reason: 'one refresh per request: a 503 never loops refreshes');
        expect(expired, 0);
        expect(await api.getRefreshToken(), 'refresh-1');
        expect(await api.getAccessToken(), 'access-1');
      }
    });

    test('H243 venue Wi-Fi: a refresh answered 429 carries the server\'s Retry-After, signs nobody out and is sent once', () async {
      var refreshes = 0;
      final client = MockClient((request) async {
        if (request.url.path.endsWith('/auth/refresh')) {
          refreshes++;
          return http.Response(jsonEncode({'code': 'REFRESH_RATE_LIMITED', 'retryAfter': 12}), 429, headers: {'retry-after': '12'});
        }
        return http.Response('{}', 401);
      });
      final api = ApiClient(httpClient: client);
      var expired = 0;
      api.onSessionExpired = () => expired++;
      await api.storeTokens('access-1', 'refresh-1');
      final e = await api.get('/offers/mine').then<ApiException?>((_) => null, onError: (Object e) => e as ApiException);
      expect(e!.statusCode, 429, reason: 'a slowed-down renewal is "wait", never a 401 sign-out');
      expect(e.retryAfter, const Duration(seconds: 12), reason: 'before H243 a refresh 429 dropped the server\'s wait');
      expect(e.retryAfterSeconds, 12);
      expect(e.message, 'Too many requests. Please try again in 1 minute.');
      expect(refreshes, 1, reason: 'one refresh per request: a 429 never loops refreshes');
      expect(expired, 0);
      expect(await api.getRefreshToken(), 'refresh-1');
      expect(await api.getAccessToken(), 'access-1');
    });

    test('H243: a refresh 429 without Retry-After keeps the tokens and leaves the wait to the caller (no guess)', () async {
      final client = MockClient((request) async {
        if (request.url.path.endsWith('/auth/refresh')) return http.Response('"ThrottlerException: Too Many Requests"', 429);
        return http.Response('{}', 401);
      });
      final api = ApiClient(httpClient: client);
      await api.storeTokens('access-1', 'refresh-1');
      final e = await api.get('/offers/mine').then<ApiException?>((_) => null, onError: (Object e) => e as ApiException);
      expect(e!.statusCode, 429);
      expect(e.retryAfter, isNull);
      expect(await api.getRefreshToken(), 'refresh-1');
    });

    test('429 is unchanged: Retry-After and the minutes message', () async {
      final e = await failure(429, {'retry-after': '90'});
      expect(e.retryAfter, const Duration(seconds: 90));
      expect(e.retryAfterSeconds, 90);
      expect(e.message, 'Too many requests. Please try again in 2 minutes.');
    });
  });

  test('CF-19 / CF-17: a refresh answered with 503 (rate-limit store down) keeps the tokens', () async {
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/auth/refresh')) return http.Response(jsonEncode({'code': 'RATE_LIMIT_UNAVAILABLE'}), 503);
      return http.Response('{}', 401);
    });
    final api = ApiClient(httpClient: client);
    await api.storeTokens('access-1', 'refresh-1');
    await expectLater(api.post('/attendance/clock-out', body: {}), throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 503)));
    expect(await api.getRefreshToken(), 'refresh-1');
    expect(await api.getAccessToken(), 'access-1');
  });

  test('CF-19: the rotated refresh token is written before the access token', () async {
    final api = ApiClient(httpClient: MockClient((_) async => http.Response('{}', 200)));
    await api.storeTokens('access-2', 'refresh-2');
    final relevant = writes.where((k) => k.contains('Token') || k.contains('token')).toList();
    expect(relevant.length, 2);
    expect(relevant.first.toLowerCase(), contains('refresh'));
  });

  test('CF-19: request and refresh timeouts are bounded', () {
    expect(ApiClient.requestTimeout, lessThanOrEqualTo(const Duration(seconds: 30)));
    expect(ApiClient.refreshTimeout, lessThanOrEqualTo(const Duration(seconds: 30)));
  });
}

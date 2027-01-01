import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/app.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/core/auth/biometric_authenticator.dart';
import 'package:rab_staff/core/push/push_registration_service.dart';
import 'package:rab_staff/core/realtime/realtime_connection_service.dart';
import 'package:rab_staff/features/home/attendance_provider.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/offers/offers_provider.dart';
import 'package:rab_staff/navigation/app_shell.dart';

import 'support/biometric_test_support.dart';
import 'support/reduced_motion.dart';

/// Phase C1b — the Flutter realtime client against a fake SSE server, on fake
/// time (`tester.pump`): every stream is a real `Stream<List<int>>` body.
const _userId = '33333333-3333-4333-8333-333333333333';
const _otherUserId = '55555555-5555-4555-8555-555555555555';

class _Random implements Random {
  _Random(this.value);
  final double value;
  @override
  double nextDouble() => value;
  @override
  int nextInt(int max) => 0;
  @override
  bool nextBool() => false;
}

class _Read {
  _Read(this.path, this.background);
  final String path;
  final String? background;
}

class _Server {
  /// Status of each next stream request (200 when the queue is empty).
  final statuses = <int>[];
  final retryAfter = <int, String>{};
  bool sseContentType = true;
  final streamHeaders = <Map<String, String>>[];
  final streamUrls = <Uri>[];
  final reads = <_Read>[];
  StreamController<List<int>>? live;

  /// F9: every 200 stream opened, in order, and which of them the client
  /// cancelled (closed).
  final lives = <StreamController<List<int>>>[];
  final cancelledStreams = <int>{};
  bool isCancelled(int index) => cancelledStreams.contains(index);
  void pushTo(int index, String frame) => lives[index].add(utf8.encode(frame));

  /// F9: the access token sign-in returns, and what `/auth/refresh` does.
  String loginAccessToken = 'tok-a';
  String Function()? nextAccessToken;
  int refreshStatus = 200;
  bool refreshFailsOffline = false;
  int refreshCalls = 0;
  String? lastIssuedToken;

  /// F9 review I-1: holds `/auth/refresh` open until completed.
  Completer<void>? refreshGate;

  /// F9 review I-1: each path answers 401 once (an expired access token).
  final unauthorizedOnce = <String>{};

  /// The next N stream requests fail before any response (offline, DNS).
  int failNextStreams = 0;

  /// `/auth/me` answers 403 from this call on (1 = the sign-in's own read).
  int? refuseAuthMeFrom;
  int authMeCalls = 0;
  int eventCounter = 0;

  int get streams => streamHeaders.length;
  int readsOf(String path) => reads.where((r) => r.path == path).length;

  http.StreamedResponse _json(Object body, [int status = 200]) =>
      http.StreamedResponse(
        Stream.value(utf8.encode(jsonEncode(body))),
        status,
      );

  late final http.Client client = MockClient.streaming((request, _) async {
    final path = request.url.path.replaceFirst('/rest/v1', '');
    if (path == RealtimeConnectionService.streamPath) {
      streamHeaders.add(request.headers);
      streamUrls.add(request.url);
      if (failNextStreams > 0) {
        failNextStreams--;
        throw http.ClientException('Failed host lookup');
      }
      final status = statuses.isEmpty ? 200 : statuses.removeAt(0);
      if (status != 200) {
        return http.StreamedResponse(
          const Stream<List<int>>.empty(),
          status,
          headers: {
            if (retryAfter[status] != null) 'retry-after': retryAfter[status]!,
          },
        );
      }
      final controller = live = StreamController<List<int>>();
      final index = lives.length;
      lives.add(controller);
      controller.onCancel = () => cancelledStreams.add(index);
      return http.StreamedResponse(
        controller.stream,
        200,
        headers: {if (sseContentType) 'content-type': 'text/event-stream'},
      );
    }
    reads.add(_Read(path, request.headers[kBackgroundRequestHeader]));
    if (path == '/auth/refresh') {
      refreshCalls++;
      final gate = refreshGate;
      if (gate != null) await gate.future;
      if (refreshFailsOffline) throw http.ClientException('Network is unreachable');
      if (refreshStatus != 200) return _json({'message': 'no'}, refreshStatus);
      final token = lastIssuedToken = (nextAccessToken ?? () => 'tok-r$refreshCalls')();
      return _json({'accessToken': token, 'refreshToken': 'ref-r$refreshCalls'});
    }
    if (unauthorizedOnce.remove(path)) return _json({'message': 'expired'}, 401);
    return switch (path) {
      '/auth/login' => _json({'accessToken': loginAccessToken, 'refreshToken': 'ref-a'}),
      '/auth/me' =>
        ++authMeCalls >= (refuseAuthMeFrom ?? 1 << 30)
            ? _json({'message': 'no'}, 403)
            : _json(fakeUserJson(id: _userId)),
      '/auth/logout' => _json({}),
      '/offers/mine' => _json([]),
      '/attendance/me/active' => _json({'attendance': null}),
      '/attendance/me/history' => _json([]),
      '/notifications/unread-count' => _json({'count': 0}),
      _ => _json([]),
    };
  });

  void push(String frame) => live!.add(utf8.encode(frame));
  Future<void> drop() => live!.close();

  String event(String type, {String target = _userId, String? id}) {
    eventCounter++;
    final eventId =
        id ??
        '11111111-1111-4111-8111-${eventCounter.toString().padLeft(12, '0')}';
    final body = jsonEncode({
      'version': 1,
      'eventId': eventId,
      'type': type,
      'organisationId': '22222222-2222-4222-8222-222222222222',
      'workspaceId': null,
      'targetUserId': target,
      'entityId': '44444444-4444-4444-8444-444444444444',
      'occurredAt': '2026-10-31T00:00:00.000Z',
    });
    return 'data: $body\n\n';
  }
}

typedef _Started = ({
  RealtimeConnectionService service,
  AuthProvider auth,
  OffersProvider offers,
  AttendanceProvider attendance,
  NotificationsProvider notifications,
});

/// Everything a test created, disposed INSIDE the test body (the framework
/// checks for pending timers before tear-downs run).
final _disposers = <VoidCallback>[];

void _rt(String description, Future<void> Function(WidgetTester) body) =>
    testWidgets(description, (tester) async {
      _disposers.clear();
      try {
        await body(tester);
      } finally {
        for (final dispose in _disposers.reversed) {
          dispose();
        }
        _disposers.clear();
        await tester.pump();
      }
    });

void main() {
  reduceMotionForEachTest();
  late Map<String, String> secureStore;
  setUp(() {
    secureStore = {};
    stubSecureStorageChannel(secureStore);
  });
  tearDown(clearSecureStorageChannel);

  void lifecycle(WidgetTester tester, List<AppLifecycleState> states) {
    for (final s in states) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
  }

  const toBackground = [
    AppLifecycleState.inactive,
    AppLifecycleState.hidden,
    AppLifecycleState.paused,
  ];
  const toForeground = [
    AppLifecycleState.hidden,
    AppLifecycleState.inactive,
    AppLifecycleState.resumed,
  ];

  Future<AuthProvider> signIn(WidgetTester tester, _Server server) async {
    final auth = AuthProvider(
      apiClient: ApiClient(httpClient: server.client),
      biometricAuthenticator: FakeBiometricAuthenticator(
        capability: BiometricCapability.unavailable,
      ),
    );
    _disposers.add(auth.dispose);
    await tester.pump();
    await auth.login('alice@example.test', 'not-a-real-password-1A!');
    await tester.pump();
    expect(auth.user?.id, _userId);
    return auth;
  }

  Future<_Started> start(
    WidgetTester tester,
    _Server server, {
    double random = 0,
    DateTime Function()? wallNow,
  }) async {
    final auth = await signIn(tester, server);
    final offers = OffersProvider(auth.api);
    final attendance = AttendanceProvider(auth.api);
    final notifications = NotificationsProvider(auth.api);
    await tester.pump();
    server.reads.clear();
    final service = RealtimeConnectionService(
      api: auth.api,
      auth: auth,
      offers: offers,
      attendance: attendance,
      notifications: notifications,
      random: _Random(random),
      wallNow: wallNow,
    );
    await tester.pump();
    _disposers.addAll([
      offers.dispose,
      attendance.dispose,
      notifications.dispose,
      service.dispose,
    ]);
    return (
      service: service,
      auth: auth,
      offers: offers,
      attendance: attendance,
      notifications: notifications,
    );
  }

  group('disabled / refused', () {
    for (final status in [204, 404]) {
      _rt('$status: one request, then silence (no reconnect loop)', (
        tester,
      ) async {
        final server = _Server()..statuses.add(status);
        final s = await start(tester, server);
        expect(server.streams, 1);
        await tester.pump(const Duration(minutes: 30));
        expect(server.streams, 1);
        expect(s.service.status, RealtimeConnectionStatus.disabled);
        // Even a resume never reopens a disabled stream for this identity.
        lifecycle(tester, toBackground);
        lifecycle(tester, toForeground);
        await tester.pump(const Duration(minutes: 5));
        expect(server.streams, 1);
      });
    }

    _rt('a 200 that is not an event stream is treated as disabled', (
      tester,
    ) async {
      final server = _Server()..sseContentType = false;
      final s = await start(tester, server);
      await tester.pump(const Duration(minutes: 10));
      expect(server.streams, 1);
      expect(s.service.status, RealtimeConnectionStatus.disabled);
    });

    for (final status in [401, 403]) {
      _rt('$status: one shared refresh (/auth/me), one retry, then stopped', (
        tester,
      ) async {
        final server = _Server()..statuses.addAll([status, status]);
        final s = await start(tester, server);
        await tester.pump();
        expect(server.streams, 2);
        expect(server.readsOf('/auth/me'), 1);
        expect(s.service.status, RealtimeConnectionStatus.stopped);
        await tester.pump(const Duration(minutes: 30));
        expect(server.streams, 2);
      });
    }

    _rt('401 then accepted after the refresh: connected', (tester) async {
      final server = _Server()..statuses.add(401);
      final s = await start(tester, server);
      await tester.pump();
      expect(server.streams, 2);
      expect(s.service.status, RealtimeConnectionStatus.connected);
    });

    _rt('401 whose refresh is refused: stopped, never retried', (tester) async {
      final server = _Server()
        ..statuses.add(401)
        ..refuseAuthMeFrom = 2;
      final s = await start(tester, server);
      await tester.pump();
      await tester.pump(const Duration(minutes: 30));
      expect(server.streams, 1);
      expect(s.service.status, RealtimeConnectionStatus.stopped);
    });
  });

  _rt('stream request: background header, bearer header, no token in the URL', (
    tester,
  ) async {
    final server = _Server();
    final s = await start(tester, server);
    expect(s.service.status, RealtimeConnectionStatus.connected);
    expect(server.streamHeaders.single[kBackgroundRequestHeader], '1');
    expect(server.streamHeaders.single['Authorization'], 'Bearer tok-a');
    expect(server.streamHeaders.single['Accept'], 'text/event-stream');
    expect(server.streamUrls.single.toString(), isNot(contains('tok-a')));
  });

  _rt('429 waits Retry-After (never less), then reconnects', (tester) async {
    final server = _Server()
      ..statuses.add(429)
      ..retryAfter[429] = '90';
    final s = await start(tester, server);
    expect(s.service.lastDelay, const Duration(seconds: 90));
    await tester.pump(const Duration(seconds: 89));
    expect(server.streams, 1);
    await tester.pump(const Duration(seconds: 2));
    expect(server.streams, 2);
    expect(s.service.status, RealtimeConnectionStatus.connected);
  });

  _rt('F4: 429 with Retry-After 0 waits at least 1 s', (tester) async {
    final server = _Server()
      ..statuses.add(429)
      ..retryAfter[429] = '0';
    final s = await start(tester, server);
    expect(
      s.service.lastDelay!,
      greaterThanOrEqualTo(const Duration(seconds: 1)),
    );
    await tester.pump(const Duration(milliseconds: 999));
    expect(server.streams, 1);
    await tester.pump(const Duration(milliseconds: 2));
    expect(server.streams, 2);
  });

  _rt('429 without Retry-After waits 30 s plus up to 20 % jitter', (
    tester,
  ) async {
    final server = _Server()..statuses.add(429);
    final s = await start(tester, server, random: .999999);
    expect(s.service.lastDelay!, greaterThan(const Duration(seconds: 35)));
    expect(
      s.service.lastDelay!,
      lessThanOrEqualTo(const Duration(seconds: 36)),
    );
  });

  _rt('watchdog: no byte for 50 s reconnects; keepalives keep it up', (
    tester,
  ) async {
    final server = _Server();
    final s = await start(tester, server);
    for (var i = 0; i < 8; i++) {
      await tester.pump(const Duration(seconds: 25));
      server.push(': keepalive\n\n');
    }
    await tester.pump();
    expect(server.streams, 1, reason: '200 s of keepalives: same stream');
    await tester.pump(const Duration(seconds: 49));
    expect(server.streams, 1);
    await tester.pump(const Duration(seconds: 2));
    expect(server.streams, 2, reason: 'dropped and reopened (0.5 s backoff)');
    expect(s.service.status, RealtimeConnectionStatus.connected);
  });

  _rt('backoff grows on short-lived connections and resets only after one that '
      'stayed up for 60 s', (tester) async {
    final server = _Server();
    final s = await start(tester, server); // random 0 → 50 % of each step
    final delays = <Duration>[];
    for (var i = 0; i < 4; i++) {
      await tester.pump(const Duration(seconds: 10)); // up, not for 60 s
      server.push(': keepalive\n\n');
      await server.drop();
      await tester.pump();
      delays.add(s.service.lastDelay!);
      await tester.pump(s.service.lastDelay!);
    }
    // R3: the server ended each stream cleanly, so the FIRST retry is full
    // jitter over 0–10 s (random 0 → 0); later ones keep the 1 s ×2 steps.
    expect(delays, [
      Duration.zero,
      const Duration(seconds: 1),
      const Duration(seconds: 2),
      const Duration(seconds: 4),
    ]);
    // A connection that stays up ≥ 60 s resets the backoff.
    for (var i = 0; i < 3; i++) {
      await tester.pump(const Duration(seconds: 21));
      server.push(': keepalive\n\n');
    }
    await server.drop();
    await tester.pump();
    expect(s.service.lastDelay, Duration.zero, reason: 'a first retry again');
    expect(s.service.attempt, 1);
  });

  _rt('a reconnect after a drop reconciles; the first connect does not', (
    tester,
  ) async {
    final server = _Server();
    await start(tester, server);
    await tester.pump(const Duration(seconds: 1));
    expect(server.reads, isEmpty, reason: 'no reconcile on first connect');
    await server.drop();
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(server.streams, 2);
    await tester.pump(const Duration(milliseconds: 10));
    expect(server.readsOf('/offers/mine'), 1);
    expect(server.readsOf('/attendance/me/active'), 1);
    expect(server.readsOf('/attendance/me/history'), 1);
    expect(server.readsOf('/notifications/unread-count'), 1);
    expect(server.reads.every((r) => r.background == '1'), isTrue);
  });

  group('events', () {
    test('every catalogue type maps to the right refresh', () {
      Set<RealtimeRefresh> staff(String type) =>
          realtimeRefreshesFor({type}, staff: true, venueManager: false);
      Set<RealtimeRefresh> vm(String type) =>
          realtimeRefreshesFor({type}, staff: false, venueManager: true);
      for (final type in [
        'offer.sent',
        'offer.accepted',
        'offer.confirmed',
        'offer.declined',
        'offer.withdrawn',
        'offer.expired',
        'offer.rejected',
        'shift.updated',
        'shift.cancelled',
      ]) {
        expect(staff(type), {RealtimeRefresh.offers}, reason: type);
        expect(vm(type), {RealtimeRefresh.venueManager}, reason: type);
      }
      for (final type in [
        'shift_request.created',
        'shift_request.approved',
        'shift_request.declined',
      ]) {
        expect(staff(type), isEmpty, reason: type);
        expect(vm(type), {RealtimeRefresh.venueManager}, reason: type);
      }
      expect(staff('attendance.changed'), {
        RealtimeRefresh.attendance,
        RealtimeRefresh.history,
      });
      expect(vm('attendance.changed'), {RealtimeRefresh.venueManager});
      expect(staff('payroll.record_changed'), {RealtimeRefresh.history});
      expect(vm('payroll.record_changed'), isEmpty);
      expect(staff('notification.created'), {RealtimeRefresh.unreadCount});
      expect(vm('notification.created'), {RealtimeRefresh.unreadCount});
      expect(staff('navigation_layout.saved'), isEmpty);
    });

    _rt('a burst is coalesced (~0.5 s) into one background refresh of each '
        'affected provider', (tester) async {
      final server = _Server();
      await start(tester, server);
      server
        ..push(server.event('offer.declined'))
        ..push(server.event('offer.withdrawn'))
        ..push(server.event('shift.cancelled'))
        ..push(server.event('attendance.changed'))
        ..push(server.event('notification.created'));
      await tester.pump(const Duration(milliseconds: 400));
      expect(server.reads, isEmpty, reason: 'still coalescing');
      await tester.pump(const Duration(milliseconds: 200));
      await tester.pump();
      expect(server.readsOf('/offers/mine'), 1);
      expect(server.readsOf('/attendance/me/active'), 1);
      expect(server.readsOf('/attendance/me/history'), 1);
      expect(server.readsOf('/notifications/unread-count'), 1);
      expect(server.reads.every((r) => r.background == '1'), isTrue);
    });

    _rt("another user's event, a duplicate id and a malformed frame refresh "
        'nothing', (tester) async {
      final server = _Server();
      await start(tester, server);
      server.push(server.event('offer.sent', target: _otherUserId));
      server.push('data: {not json}\n\n');
      await tester.pump(const Duration(seconds: 1));
      expect(server.reads, isEmpty);
      final frame = server.event('offer.sent');
      server.push(frame);
      await tester.pump(const Duration(seconds: 1));
      expect(server.readsOf('/offers/mine'), 1);
      server.push(frame); // at-least-once redelivery
      await tester.pump(const Duration(seconds: 1));
      expect(server.readsOf('/offers/mine'), 1);
    });

    _rt('after sign-out the stream stops and no event is applied', (
      tester,
    ) async {
      final server = _Server();
      final s = await start(tester, server);
      unawaited(s.auth.logout());
      await tester.pump();
      server.push(server.event('offer.sent'));
      await tester.pump(const Duration(seconds: 1));
      expect(server.readsOf('/offers/mine'), 0);
      expect(s.service.status, RealtimeConnectionStatus.stopped);
      await tester.pump(const Duration(minutes: 5));
      expect(server.streams, 1);
    });
  });

  _rt('while live the notification poll slows to 120 s; it reverts when the '
      'stream is gone', (tester) async {
    final server = _Server();
    final s = await start(tester, server);
    expect(s.service.isLive, isTrue);
    // Keepalives keep the stream (and the slow poll) alive. 120 s ±20 % =
    // 96–144 s: nothing by 95 s (a 60 s poll would have run by 72 s).
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(seconds: 19));
      server.push(': keepalive\n\n');
    }
    expect(server.readsOf('/notifications/unread-count'), 0);
    for (var i = 0; i < 3; i++) {
      await tester.pump(const Duration(seconds: 19));
      server.push(': keepalive\n\n');
    }
    expect(server.readsOf('/notifications/unread-count'), 1);
    // The server turns realtime off: back to 60 s ±20 %.
    server.statuses.add(204);
    await server.drop();
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(s.service.status, RealtimeConnectionStatus.disabled);
    final before = server.readsOf('/notifications/unread-count');
    await tester.pump(const Duration(seconds: 73));
    expect(server.readsOf('/notifications/unread-count'), greaterThan(before));
  });

  group('R2 item 6: a reset of an open stream gets the 0–10 s first retry', () {
    for (final r in [0.0, 0.5, 0.999]) {
      _rt('a reset after the stream opened: full jitter over 0–10 s '
          '(random $r)', (tester) async {
        final server = _Server();
        final s = await start(tester, server, random: r);
        server.live!.addError(Exception('connection reset'));
        await tester.pump();
        final expected = Duration(microseconds: (10e6 * r).round());
        expect(s.service.lastDelay, expected);
        expect(s.service.lastDelay!, lessThan(const Duration(seconds: 10)));
        if (expected > Duration.zero) {
          await tester.pump(expected - const Duration(milliseconds: 1));
          expect(server.streams, 1);
        }
        await tester.pump(const Duration(milliseconds: 2));
        expect(server.streams, 2);
      });
    }

    _rt('a reset is not the old 0.5–1 s retry (random .5 waits 5 s, not '
        '750 ms)', (tester) async {
      final server = _Server();
      final s = await start(tester, server, random: .5);
      server.live!.addError(Exception('connection reset'));
      await tester.pump();
      expect(s.service.lastDelay, const Duration(seconds: 5));
      await tester.pump(const Duration(seconds: 1));
      expect(server.streams, 1);
    });

    _rt('a reset of a connection that held (backoff reset) is spread too', (
      tester,
    ) async {
      final server = _Server()..statuses.add(502);
      final s = await start(tester, server, random: .5);
      await tester.pump(const Duration(seconds: 5)); // live, attempt 1
      expect(s.service.attempt, 1);
      for (var i = 0; i < 3; i++) {
        await tester.pump(const Duration(seconds: 20));
        server.push(': keepalive\n\n'); // inside the 50 s watchdog
      }
      await tester.pump(const Duration(seconds: 5)); // up 65 s ≥ 60 s
      server.live!.addError(Exception('connection reset'));
      await tester.pump();
      expect(s.service.attempt, 1);
      expect(s.service.lastDelay, const Duration(seconds: 5));
    });

    _rt('only the first retry is spread: a failed reconnect continues the '
        'backoff (2nd retry 1–2 s)', (tester) async {
      final server = _Server();
      final s = await start(tester, server, random: .5);
      server.failNextStreams = 1;
      server.live!.addError(Exception('connection reset'));
      await tester.pump();
      expect(s.service.lastDelay, const Duration(seconds: 5));
      await tester.pump(const Duration(seconds: 5));
      expect(server.streams, 2);
      // 2 s × (0.5 + 0.25) = 1.5 s
      expect(s.service.lastDelay, const Duration(milliseconds: 1500));
      await tester.pump(const Duration(milliseconds: 1501));
      expect(server.streams, 3);
      expect(s.service.status, RealtimeConnectionStatus.connected);
    });

    _rt('the watchdog drop of a silent stream is not a reset: 0.5–1 s even '
        'at random → 1', (tester) async {
      final server = _Server();
      final s = await start(tester, server, random: .999);
      await tester.pump(const Duration(seconds: 51));
      expect(
        s.service.lastDelay!,
        greaterThanOrEqualTo(const Duration(milliseconds: 500)),
      );
      expect(
        s.service.lastDelay!,
        lessThanOrEqualTo(const Duration(seconds: 1)),
      );
    });
  });

  group('R3 client follow-up', () {
    for (final r in [0.0, 0.5, 0.999]) {
      _rt('a clean end of stream: the first retry is full jitter over 0–10 s '
          '(random $r)', (tester) async {
        final server = _Server();
        final s = await start(tester, server, random: r);
        await server.drop();
        await tester.pump();
        final expected = Duration(microseconds: (10e6 * r).round());
        expect(s.service.lastDelay, expected);
        expect(s.service.lastDelay!, lessThan(const Duration(seconds: 10)));
        if (expected > Duration.zero) {
          await tester.pump(expected - const Duration(milliseconds: 1));
          expect(server.streams, 1);
        }
        await tester.pump(const Duration(milliseconds: 2));
        expect(server.streams, 2);
      });
    }

    for (final status in [500, 502, 503, 504]) {
      _rt('a $status without Retry-After gets the 0–10 s first retry, then the '
          'existing backoff', (tester) async {
        final server = _Server()..statuses.addAll([status, status]);
        final s = await start(tester, server, random: .3);
        expect(s.service.lastDelay, const Duration(seconds: 3));
        await tester.pump(const Duration(seconds: 3));
        expect(server.streams, 2);
        // 2 s × (0.5 + 0.15) = 1.3 s
        expect(s.service.lastDelay, const Duration(milliseconds: 1300));
      });
    }

    _rt('a request that fails before the stream opens keeps the 0.5–1 s '
        'first retry', (tester) async {
      final server = _Server()..failNextStreams = 1;
      final s = await start(tester, server, random: .5);
      expect(server.streams, 1);
      expect(s.service.lastDelay, const Duration(milliseconds: 750));
      await tester.pump(const Duration(milliseconds: 751));
      expect(server.streams, 2);
      expect(s.service.status, RealtimeConnectionStatus.connected);
    });

    _rt('503 + Retry-After: 5 waits 5 s plus up to 20 %, then connects', (
      tester,
    ) async {
      final server = _Server()
        ..statuses.add(503)
        ..retryAfter[503] = '5';
      final s = await start(tester, server, random: .5);
      expect(s.service.lastDelay, const Duration(milliseconds: 5500));
      expect(s.service.status, RealtimeConnectionStatus.reconnecting);
      await tester.pump(const Duration(milliseconds: 5499));
      expect(server.streams, 1);
      await tester.pump(const Duration(milliseconds: 2));
      expect(server.streams, 2);
      expect(s.service.status, RealtimeConnectionStatus.connected);
    });

    for (final r in [0.0, 0.999999]) {
      _rt('the 503 wait stays inside [Retry-After, Retry-After × 1.2] '
          '(random $r)', (tester) async {
        final server = _Server()
          ..statuses.add(503)
          ..retryAfter[503] = '5';
        final s = await start(tester, server, random: r);
        expect(
          s.service.lastDelay!,
          greaterThanOrEqualTo(const Duration(seconds: 5)),
        );
        expect(
          s.service.lastDelay!,
          lessThanOrEqualTo(const Duration(seconds: 6)),
        );
      });
    }

    _rt('every Retry-After is clamped to 1 s … 5 min', (tester) async {
      final server = _Server()
        ..statuses.add(503)
        ..retryAfter[503] = '86400';
      final s = await start(tester, server);
      expect(s.service.lastDelay, const Duration(minutes: 5));
    });

    _rt('repeated 503s keep backing off (never shorter than the backoff '
        'reached)', (tester) async {
      final server = _Server()
        ..statuses.addAll(List.filled(8, 503))
        ..retryAfter[503] = '5';
      final s = await start(tester, server, random: .999999);
      final delays = <Duration>[];
      for (var i = 0; i < 7; i++) {
        delays.add(s.service.lastDelay!);
        await tester.pump(s.service.lastDelay!);
      }
      expect(delays.every((d) => d >= const Duration(seconds: 5)), isTrue);
      expect(delays.last, greaterThan(const Duration(seconds: 29)));
    });

    _rt('`: reconnect` is a planned close: never an event or an error, and it '
        'does not grow the backoff', (tester) async {
      final server = _Server()..statuses.addAll([502, 502]);
      final s = await start(tester, server, random: .5);
      // 502 → 5 s; 502 → 1.5 s; then a live stream at attempt 2.
      await tester.pump(const Duration(seconds: 5));
      await tester.pump(const Duration(milliseconds: 1500));
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.attempt, 2);
      server.push(': connected\n\n');
      await tester.pump(const Duration(seconds: 20));
      server.push(': keepalive\n\n');
      await tester.pump(const Duration(seconds: 10)); // up 30 s ≥ one keepalive
      server.reads.clear();
      server.push(': reconnect\n\n');
      await server.drop();
      await tester.pump();
      expect(s.service.status, RealtimeConnectionStatus.reconnecting);
      expect(s.service.attempt, 1, reason: 'the backoff started over');
      expect(s.service.lastDelay, const Duration(seconds: 5));
      await tester.pump(const Duration(milliseconds: 600)); // past the coalesce
      expect(server.reads, isEmpty, reason: 'a comment is never an event');
    });

    _rt('a reset right after `: reconnect` is still the planned close', (
      tester,
    ) async {
      final server = _Server()..statuses.add(502);
      final s = await start(tester, server, random: .5);
      await tester.pump(const Duration(seconds: 5)); // live, attempt 1
      await tester.pump(const Duration(seconds: 20));
      server.push(': keepalive\n\n');
      await tester.pump(const Duration(seconds: 10));
      server.push(': reconnect\n\n');
      await tester.pump();
      server.live!.addError(Exception('connection reset'));
      await tester.pump();
      expect(s.service.attempt, 1);
      expect(s.service.lastDelay, const Duration(seconds: 5), reason: '0–10 s');
    });

    _rt('a silent stream after `: reconnect` (its end lost) is still the '
        'planned close when the watchdog drops it', (tester) async {
      final server = _Server()..statuses.add(502);
      final s = await start(tester, server, random: .5);
      await tester.pump(const Duration(seconds: 5));
      await tester.pump(const Duration(seconds: 20));
      server.push(': keepalive\n\n');
      await tester.pump(const Duration(seconds: 10));
      server.push(': reconnect\n\n');
      await tester.pump(const Duration(seconds: 51)); // the watchdog
      expect(s.service.attempt, 1);
      expect(s.service.lastDelay, const Duration(seconds: 5));
    });

    _rt('the watchdog is a network drop: 0.5–1 s first retry', (tester) async {
      final server = _Server();
      final s = await start(tester, server, random: .5);
      await tester.pump(const Duration(seconds: 51));
      expect(s.service.lastDelay, const Duration(milliseconds: 750));
    });

    _rt('a drop inside the reconcile window: no reconcile then, one on the '
        'next connect', (tester) async {
      final server = _Server();
      await start(tester, server, random: .75);
      await server.drop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 7500));
      await tester.pump();
      expect(server.streams, 2);
      await tester.pump(const Duration(milliseconds: 500)); // inside 1.5 s
      await server.drop();
      await tester.pump(const Duration(seconds: 2));
      expect(
        server.readsOf('/offers/mine'),
        0,
        reason: 'dropped before it ran',
      );
      await tester.pump(const Duration(seconds: 8)); // reconnected (2nd retry)
      await tester.pump(const Duration(seconds: 2));
      expect(server.readsOf('/offers/mine'), 1);
    });

    _rt('background inside the reconcile window: no reads afterwards', (
      tester,
    ) async {
      final server = _Server();
      await start(tester, server, random: .75);
      await server.drop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 7500));
      await tester.pump();
      lifecycle(tester, toBackground);
      await tester.pump(const Duration(seconds: 5));
      expect(server.readsOf('/offers/mine'), 0);
    });

    _rt('a `: reconnect` on a stream that did not hold one keepalive still '
        'backs off', (tester) async {
      final server = _Server()..statuses.add(502);
      final s = await start(tester, server, random: .5);
      await tester.pump(const Duration(seconds: 5));
      expect(s.service.status, RealtimeConnectionStatus.connected);
      server.push(': reconnect\n\n');
      await server.drop();
      await tester.pump();
      expect(s.service.attempt, 2);
    });

    _rt('a planned close never weakens sign-out: a refused reconnect stops', (
      tester,
    ) async {
      final server = _Server();
      final s = await start(tester, server);
      await tester.pump(const Duration(seconds: 30));
      server
        ..statuses.addAll([401, 401])
        ..refuseAuthMeFrom = server.authMeCalls + 1;
      server.push(': reconnect\n\n');
      await server.drop();
      await tester.pump();
      await tester.pump(const Duration(seconds: 10));
      expect(s.service.status, RealtimeConnectionStatus.stopped);
      final streams = server.streams;
      await tester.pump(const Duration(minutes: 30));
      expect(server.streams, streams, reason: 'signed out stays signed out');
    });

    _rt('the reconnect reconcile is jittered over 0–2 s', (tester) async {
      final server = _Server();
      await start(tester, server, random: .75);
      await server.drop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 7500)); // 0.75 × 10 s
      await tester.pump();
      expect(server.streams, 2);
      await tester.pump(const Duration(milliseconds: 1400)); // 0.75 × 2 s
      expect(
        server.readsOf('/offers/mine'),
        0,
        reason: 'not before the jitter',
      );
      await tester.pump(const Duration(milliseconds: 200));
      expect(server.readsOf('/offers/mine'), 1);
    });
  });

  _rt('a resume while already connected never opens a second stream', (
    tester,
  ) async {
    final server = _Server();
    final s = await start(tester, server);
    expect(s.service.status, RealtimeConnectionStatus.connected);
    lifecycle(tester, const [
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]);
    await tester.pump(const Duration(seconds: 5));
    expect(server.streams, 1, reason: 'no overlapping streams');
    expect(s.service.status, RealtimeConnectionStatus.connected);
  });

  _rt('dispose closes the stream: a later frame is ignored without error', (
    tester,
  ) async {
    final server = _Server();
    final s = await start(tester, server);
    _disposers.remove(s.service.dispose);
    s.service.dispose();
    await tester.pump();
    server.reads.clear();
    expect(() => server.push(server.event('offer.sent')), returnsNormally);
    await tester.pump(const Duration(seconds: 1));
    expect(server.reads, isEmpty);
    await tester.pump(const Duration(minutes: 5));
    expect(server.streams, 1, reason: 'never reconnects after dispose');
  });

  _rt('background closes the stream; resume reopens it without a reconcile '
      '(the shells own that)', (tester) async {
    final server = _Server();
    final s = await start(tester, server);
    lifecycle(tester, toBackground);
    await tester.pump();
    expect(s.service.status, RealtimeConnectionStatus.offline);
    await tester.pump(const Duration(minutes: 10));
    expect(server.streams, 1);
    server.reads.clear();
    lifecycle(tester, toForeground);
    await tester.pump();
    expect(server.streams, 2);
    expect(s.service.status, RealtimeConnectionStatus.connected);
    // NotificationsProvider's own resume refresh is the only read.
    expect(
      server.reads.where((r) => r.path != '/notifications/unread-count'),
      isEmpty,
    );
  });

  _rt('app startup instantiates realtime and push; a 204 server gets exactly '
      'one stream request, then silence', (tester) async {
    final server = _Server()..statuses.add(204);
    final auth = AuthProvider(
      apiClient: ApiClient(httpClient: server.client),
      biometricAuthenticator: FakeBiometricAuthenticator(
        capability: BiometricCapability.unavailable,
      ),
    );
    await tester.pumpWidget(
      ChangeNotifierProvider<AuthProvider>.value(
        value: auth,
        child: const RabApp(),
      ),
    );
    await tester.pumpAndSettle();
    expect(server.streams, 0, reason: 'signed out: no stream');
    await auth.login('alice@example.test', 'not-a-real-password-1A!');
    await tester.pumpAndSettle();
    final shell = tester.element(find.byType(AppShell));
    final realtime = Provider.of<RealtimeConnectionService>(
      shell,
      listen: false,
    );
    expect(
      Provider.of<PushRegistrationService>(shell, listen: false),
      isNotNull,
    );
    expect(server.streams, 1);
    expect(realtime.status, RealtimeConnectionStatus.disabled);
    await tester.pump(const Duration(minutes: 10));
    expect(server.streams, 1);
    await tester.pumpWidget(const SizedBox());
  });

  _rt('AppShell staff reconcile slows to 120 s while the stream is live and '
      'reverts to 30 s ±20 % when it is gone', (tester) async {
    final server = _Server();
    final auth = AuthProvider(
      apiClient: ApiClient(httpClient: server.client),
      biometricAuthenticator: FakeBiometricAuthenticator(
        capability: BiometricCapability.unavailable,
      ),
    );
    _disposers.add(auth.dispose);
    await tester.pumpWidget(
      ChangeNotifierProvider<AuthProvider>.value(
        value: auth,
        child: const RabApp(),
      ),
    );
    await tester.pumpAndSettle();
    await auth.login('alice@example.test', 'not-a-real-password-1A!');
    await tester.pumpAndSettle();
    final realtime = Provider.of<RealtimeConnectionService>(
      tester.element(find.byType(AppShell)),
      listen: false,
    );
    expect(realtime.isLive, isTrue);
    int timed() => server.reads
        .where((r) => r.path == '/offers/mine' && r.background == '1')
        .length;
    for (var i = 0; i < 4; i++) {
      await tester.pump(const Duration(seconds: 23));
      server.push(': keepalive\n\n');
    }
    expect(
      timed(),
      0,
      reason: 'live: no 30 s reconcile within 92 s (120 s -20 % = 96 s)',
    );
    server.statuses.add(204);
    await server.drop();
    // R3: the first retry after the server ended the stream is 0–10 s.
    await tester.pump(const Duration(seconds: 10));
    expect(realtime.status, RealtimeConnectionStatus.disabled);
    await tester.pump(const Duration(seconds: 28));
    expect(timed(), 1, reason: 'reverted to 30 s ±20 %');
    await tester.pumpWidget(const SizedBox());
  });

  group('F9 (R2) make-before-break: refresh ahead, new stream before the old closes', () {
    DateTime clock(WidgetTester tester) => tester.binding.clock.now();
    String b64(Map<String, Object> m) =>
        base64Url.encode(utf8.encode(jsonEncode(m))).replaceAll('=', '');
    // Unsigned: the client only reads `exp`/`iat` as a scheduling hint.
    String jwt(DateTime iat, Duration life) {
      final seconds = iat.millisecondsSinceEpoch ~/ 1000;
      return '${b64({'alg': 'HS256', 'typ': 'JWT'})}.'
          '${b64({'sub': _userId, 'iat': seconds, 'exp': seconds + life.inSeconds})}.c2ln';
    }

    const life = Duration(minutes: 15);

    /// Fake time passes with a keepalive every 20 s on the given streams only.
    Future<void> hold(
      WidgetTester tester,
      _Server server,
      Duration total, {
      List<int> to = const [0],
    }) async {
      var left = total;
      const step = Duration(seconds: 20);
      while (left > Duration.zero) {
        final d = left < step ? left : step;
        await tester.pump(d);
        left -= d;
        for (final i in to) {
          if (!server.isCancelled(i)) server.pushTo(i, ': keepalive\n\n');
        }
      }
      await tester.pump();
    }

    Future<_Started> startWithToken(
      WidgetTester tester,
      _Server server, {
      Duration tokenLife = life,
    }) async {
      server
        ..loginAccessToken = jwt(clock(tester), tokenLife)
        ..nextAccessToken ??= () => jwt(clock(tester), life);
      final s = await start(tester, server, wallNow: () => clock(tester));
      expect(server.streams, 1);
      server.pushTo(0, ': connected\n\n');
      await tester.pump();
      return s;
    }

    _rt('60 s before exp: one refresh, a second stream, and the first closes only after the second\'s first line', (
      tester,
    ) async {
      final server = _Server();
      final s = await startWithToken(tester, server);
      // random 0 → lead 60 s: the handover is due 840 s in (exp is whole seconds: 839–840 s).
      await hold(tester, server, const Duration(seconds: 838));
      expect(server.refreshCalls, 0);
      expect(server.streams, 1);
      await hold(tester, server, const Duration(seconds: 3));
      expect(server.refreshCalls, 1);
      expect(server.streams, 2);
      expect(
        server.streamHeaders[1]['authorization'],
        'Bearer ${server.lastIssuedToken}',
        reason: 'the second stream uses the refreshed token',
      );
      expect(server.streamHeaders[1][kBackgroundRequestHeader], '1');
      // Make before break: both open until the new one proves it is live.
      expect(server.isCancelled(0), isFalse);
      expect(s.service.handovers, 0);
      server.reads.clear();
      server.pushTo(1, ': connected\n\n');
      await tester.pump();
      expect(server.isCancelled(0), isTrue);
      expect(server.isCancelled(1), isFalse);
      expect(s.service.handovers, 1);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.lastDelay, isNull, reason: 'a handover is not a reconnect');
      await tester.pump(const Duration(seconds: 3));
      expect(
        server.readsOf('/attendance/me/active'),
        0,
        reason: 'the old stream was not silent: nothing to reconcile',
      );
      // Events now come from the new stream.
      server.pushTo(1, server.event('offer.sent'));
      await tester.pump(const Duration(seconds: 1));
      expect(server.readsOf('/offers/mine'), 1);
      // The next handover is planned from the NEW token (exp 840 + 900 s), no
      // sooner than half a lifetime after the first attempt: due at 1679–1680 s.
      await hold(tester, server, const Duration(seconds: 832), to: [1]);
      expect(server.refreshCalls, 1);
      await hold(tester, server, const Duration(seconds: 5), to: [1]);
      expect(server.refreshCalls, 2);
      expect(server.streams, 3);
      server.pushTo(2, ': connected\n\n');
      await tester.pump();
      expect(server.isCancelled(1), isTrue);
      expect(s.service.handovers, 2);
      expect(
        server.lives.length - server.cancelledStreams.length,
        1,
        reason: 'never more than one stream left open after a handover',
      );
    });

    _rt('at most one refresh-ahead per half token lifetime, whatever the new token claims', (
      tester,
    ) async {
      // The refreshed token lives only 200 s: without the cooldown its handover
      // would be due 140 s after the first one. The cooldown (450 s, half the
      // first token's life) holds it until ~1290 s, when 200 s − 450 s leaves
      // nothing to schedule: the server's close at exp takes over.
      final server = _Server();
      server.nextAccessToken = () => jwt(clock(tester), const Duration(seconds: 200));
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      server.pushTo(1, ': connected\n\n');
      await tester.pump();
      expect(s.service.handovers, 1);
      expect(server.refreshCalls, 1);
      await hold(tester, server, const Duration(seconds: 500), to: [1]);
      expect(server.refreshCalls, 1);
      expect(server.streams, 2);
    });

    _rt('the old stream had gone quiet: the handover reconciles what may have been missed', (
      tester,
    ) async {
      final server = _Server();
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 800));
      // No byte for 41 s (> one keepalive, < the 50 s watchdog).
      await tester.pump(const Duration(seconds: 41));
      expect(server.streams, 2);
      server.reads.clear();
      server.pushTo(1, ': connected\n\n');
      await tester.pump(const Duration(seconds: 3));
      expect(s.service.handovers, 1);
      expect(server.readsOf('/attendance/me/active'), 1);
      expect(server.readsOf('/offers/mine'), 1);
    });

    _rt('no first line from the second stream within one keepalive: it is given up, the first stays', (
      tester,
    ) async {
      final server = _Server();
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.streams, 2);
      await hold(tester, server, const Duration(seconds: 26));
      expect(server.isCancelled(1), isTrue);
      expect(server.isCancelled(0), isFalse);
      expect(s.service.handovers, 0);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.lastDelay, isNull);
    });

    _rt('a refused second stream (429, the per-user cap) keeps the first; the server\'s close at exp then reconnects as usual', (
      tester,
    ) async {
      final server = _Server()..statuses.addAll([200, 429]);
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.streams, 2);
      expect(server.lives.length, 1, reason: 'the 429 opened no stream');
      expect(server.isCancelled(0), isFalse);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.lastDelay, isNull);
      await server.lives[0].close();
      await tester.pump();
      expect(s.service.status, RealtimeConnectionStatus.reconnecting);
      // R3: a server-side end gets the 0–10 s first retry (random 0 → at once).
      await tester.pump(const Duration(milliseconds: 1));
      expect(server.streams, 3);
    });

    _rt('a refused refresh ends the session: the client stops and never reconnects', (
      tester,
    ) async {
      final server = _Server()..refreshStatus = 401;
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.refreshCalls, 1);
      expect(s.service.status, RealtimeConnectionStatus.stopped);
      expect(server.streams, 1);
      expect(server.isCancelled(0), isTrue);
      expect(s.auth.user, isNull, reason: 'the usual session-expiry path ran');
      await tester.pump(const Duration(minutes: 30));
      expect(server.streams, 1);
    });

    _rt('a refresh that fails on the network keeps the stream, and is not retried within half a lifetime', (
      tester,
    ) async {
      final server = _Server()..refreshFailsOffline = true;
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.refreshCalls, 1);
      expect(server.streams, 1);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.auth.user?.id, _userId, reason: 'a network failure never ends the session');
      await hold(tester, server, const Duration(seconds: 50));
      expect(server.refreshCalls, 1);
      // The server closes the stream at exp: the ordinary reconnect follows.
      await server.lives[0].close();
      await tester.pump(const Duration(milliseconds: 1));
      expect(server.streams, 2);
    });

    _rt('review I-1: F9\'s refresh racing a 401 refresh is one refresh (single-flight); both continue on the new token', (
      tester,
    ) async {
      final server = _Server()..refreshGate = Completer<void>();
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.refreshCalls, 1, reason: "F9's refresh is in flight (held open)");
      expect(server.streams, 1);
      server
        ..unauthorizedOnce.add('/offers/mine')
        ..reads.clear();
      unawaited(s.offers.load(silent: true));
      await tester.pump();
      expect(server.readsOf('/offers/mine'), 1, reason: 'answered 401; now waits for the shared refresh');
      server.refreshGate!.complete();
      await tester.pump();
      await tester.pump();
      expect(server.refreshCalls, 1, reason: 'the 401 joined the refresh already in flight');
      expect(server.readsOf('/offers/mine'), 2, reason: 'the 401 caller retried after it');
      expect(server.streams, 2);
      expect(server.streamHeaders[1]['authorization'], 'Bearer ${server.lastIssuedToken}');
      expect(s.auth.user?.id, _userId);
    });

    _rt('review I-2: a 5xx on the refresh keeps the stream and the session', (tester) async {
      final server = _Server()..refreshStatus = 500;
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.refreshCalls, 1);
      expect(server.streams, 1);
      expect(server.isCancelled(0), isFalse);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.lastDelay, isNull);
      expect(s.auth.user?.id, _userId);
    });

    _rt('review I-2: a 503 on the second stream keeps the first', (tester) async {
      final server = _Server()..statuses.addAll([200, 503]);
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 841));
      expect(server.refreshCalls, 1);
      expect(server.streams, 2);
      expect(server.lives.length, 1, reason: 'the 503 opened no stream');
      expect(server.isCancelled(0), isFalse);
      expect(s.service.status, RealtimeConnectionStatus.connected);
      expect(s.service.lastDelay, isNull);
      expect(s.auth.user?.id, _userId);
    });

    _rt('the stored token was already rotated: no second refresh, the new stream uses it', (
      tester,
    ) async {
      final server = _Server();
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 600));
      final newer = jwt(clock(tester), life);
      await s.auth.api.storeTokens(newer, 'ref-b');
      await hold(tester, server, const Duration(seconds: 241));
      expect(server.refreshCalls, 0);
      expect(server.streams, 2);
      expect(server.streamHeaders[1]['authorization'], 'Bearer $newer');
    });

    _rt('a token too close to exp, or one with no readable exp, arms no handover', (
      tester,
    ) async {
      final server = _Server();
      // 80 s left − 60 s lead = 20 s < the 30 s minimum.
      final s = await startWithToken(tester, server, tokenLife: const Duration(seconds: 80));
      await hold(tester, server, const Duration(seconds: 75));
      expect(server.refreshCalls, 0);
      expect(server.streams, 1);
      expect(s.service.handovers, 0);
    });

    _rt('an opaque token (no exp) never schedules a refresh-ahead', (tester) async {
      final server = _Server();
      await start(tester, server, wallNow: () => clock(tester));
      server.pushTo(0, ': connected\n\n');
      await hold(tester, server, const Duration(minutes: 20));
      expect(server.refreshCalls, 0);
      expect(server.streams, 1);
    });

    _rt('going to the background cancels a pending handover', (tester) async {
      final server = _Server();
      final s = await startWithToken(tester, server);
      await hold(tester, server, const Duration(seconds: 500));
      lifecycle(tester, toBackground);
      await tester.pump(const Duration(seconds: 600));
      expect(server.refreshCalls, 0);
      expect(server.streams, 1);
      expect(s.service.status, RealtimeConnectionStatus.offline);
    });
  });
}

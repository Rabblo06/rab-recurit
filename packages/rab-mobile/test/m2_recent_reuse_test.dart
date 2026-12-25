import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/polling/recent_read.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/history/history_screen.dart';
import 'package:rab_staff/features/home/attendance_provider.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/notifications/notifications_screen.dart';
import 'package:rab_staff/features/offers/offers_provider.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';

import 'support/biometric_test_support.dart';

/// Owner M2 (2026-12-19): "Reuse a just-loaded list for 10 s; never reuse the
/// user's own action results." A screen opening or a tab switch within 10 s
/// of a successful read shows the copy in memory; everything else (the
/// person's own action, pull-to-refresh, a realtime event, sign-out) reads
/// fresh.
class _Server {
  final log = <String>[];
  final Map<String, Completer<void>> gates = {};
  final Set<String> failing = {};
  final Set<String> forbidden = {};
  bool emptyHistory = false;
  int unread = 1;
  bool firstUnread = true;
  DateTime base = DateTime.utc(2026, 10, 1, 12);

  Map<String, dynamic> attendance(int i, {String status = 'approved'}) => {
    'id': 'attendance-$i',
    'status': status,
    'clockInAt': base.subtract(Duration(days: i + 1)).toIso8601String(),
    'clockOutAt': base
        .subtract(Duration(days: i + 1))
        .add(const Duration(hours: 6))
        .toIso8601String(),
    'shiftId': 'shift-$i',
    'startsAt': base.subtract(Duration(days: i + 1)).toIso8601String(),
    'endsAt': base
        .subtract(Duration(days: i + 1))
        .add(const Duration(hours: 6))
        .toIso8601String(),
    'venueName': 'Venue $i',
    'roleName': 'Bartender',
    'staffProfileId': 'staff-1',
    'staffName': 'Test Staff',
  };

  Map<String, dynamic> notification(int i) => {
    'id': 'n-$i',
    'type': 'offer.sent',
    'title': 'New shift offer',
    'message': 'Venue $i',
    'readAt': null,
    'createdAt': base.toIso8601String(),
  };

  late final api = ApiClient(
    httpClient: MockClient((r) async {
      final path = r.url.path.replaceFirst('/rest/v1', '');
      final query = r.url.query;
      log.add('${r.method} ${query.isEmpty ? path : '$path?$query'}');
      final gate = gates[path];
      if (gate != null) await gate.future;
      if (failing.contains(path)) {
        return http.Response('{"message":"Unavailable"}', 503);
      }
      if (forbidden.contains(path)) {
        return http.Response('{"message":"Forbidden"}', 403);
      }
      Object? body;
      switch (path) {
        case '/attendance/me/active':
          body = {'attendance': null, 'serverNow': base.toIso8601String()};
        case '/attendance/me/history':
          body = {
            'data': emptyHistory ? <Object>[] : [attendance(0), attendance(1)],
            'nextCursor': null,
          };
        case '/attendance/clock-in':
          body = attendance(5, status: 'clocked_in');
        case '/attendance/clock-out':
          body = attendance(5, status: 'clocked_out');
        case '/attendance/me/shift/shift-1/team' ||
            '/attendance/me/shift/shift-2/team':
          body = [
            {
              'displayName': 'Sam',
              'startsAt': base.toIso8601String(),
              'endsAt': base.add(const Duration(hours: 6)).toIso8601String(),
              'isYou': false,
            },
          ];
        case '/notifications':
          body = [
            {
              ...notification(0),
              if (!firstUnread) 'readAt': base.toIso8601String(),
            },
          ];
        case '/notifications/unread-count':
          body = {'count': unread};
        case '/offers/mine':
          body = {'data': <Object>[], 'nextCursor': null};
        case '/auth/capabilities':
          body = {'schedule.view': true, 'venue.view': true};
        case '/shifts' || '/venues' || '/job-roles' || '/offers':
          body = {'data': <Object>[], 'total': 0};
        case '/shifts/sent':
          body = {
            'data': <Object>[],
            'total': 0,
            'counts': {'all': 0, 'pending': 0},
          };
        default:
          body = <String, Object>{};
      }
      return http.Response(jsonEncode(body), 200);
    }),
  );

  int count(String target) => log.where((l) => l == target).length;
  int countPath(String path) =>
      log.where((l) => l.split(' ')[1].split('?').first == path).length;
}

const _history = '/attendance/me/history';

void main() {
  setUp(
    () => stubSecureStorageChannel({
      'rab.accessToken': 'test',
      'rab.refreshToken': 'test',
    }),
  );
  tearDown(clearSecureStorageChannel);

  // The reuse window runs on this fake monotonic clock.
  var now = Duration.zero;
  Duration clock() => now;
  setUp(() => now = Duration.zero);

  group('RecentRead', () {
    test('fresh for 10 s after the read STARTED, then stale', () {
      final recent = RecentRead(_Server().api, clock: clock);
      expect(recent.isFresh, isFalse, reason: 'nothing loaded yet');
      final ticket = recent.begin();
      now += const Duration(seconds: 2); // the read takes 2 s
      expect(recent.loaded(ticket), isTrue);
      now += const Duration(seconds: 7);
      expect(recent.isFresh, isTrue, reason: '9 s since the read started');
      now += const Duration(seconds: 1);
      expect(recent.isFresh, isFalse, reason: '10 s is no longer fresh');
    });

    test('a write during or after the read: never fresh; a read after the '
        'write ended: fresh', () async {
      final server = _Server();
      final recent = RecentRead(server.api, clock: clock);
      recent.loaded(recent.begin());
      expect(recent.isFresh, isTrue);
      await server.api.post('/offers/o-1/accept');
      expect(recent.isFresh, isFalse, reason: "the person's own action");

      // A read that started while the write was in flight.
      final gate = server.gates['/offers/o-1/decline'] = Completer<void>();
      final write = server.api.post('/offers/o-1/decline');
      final during = recent.begin();
      gate.complete();
      await write;
      expect(recent.loaded(during), isTrue);
      expect(recent.isFresh, isFalse, reason: 'read overlapped the write');

      // A failed write counts too.
      server.failing.add('/attendance/clock-out');
      recent.loaded(recent.begin());
      await expectLater(
        server.api.post('/attendance/clock-out'),
        throwsA(isA<ApiException>()),
      );
      expect(recent.isFresh, isFalse);

      recent.loaded(recent.begin());
      expect(recent.isFresh, isTrue, reason: 'read after the write ended');
    });

    test('invalidated during the read: that read never stamps', () {
      final recent = RecentRead(_Server().api, clock: clock);
      final ticket = recent.begin();
      recent.invalidate();
      expect(recent.loaded(ticket), isFalse);
      expect(recent.isFresh, isFalse);
    });

    test('an older read finishing last never replaces a newer stamp', () {
      final recent = RecentRead(_Server().api, clock: clock);
      final older = recent.begin();
      now += const Duration(seconds: 5);
      final newer = recent.begin();
      expect(recent.loaded(newer), isTrue);
      // The caller may already have applied the older rows: no reuse at all.
      expect(recent.loaded(older), isFalse);
      expect(recent.isFresh, isFalse);
    });

    test('a write still in flight: never fresh, even for a read that ran '
        'inside it', () async {
      final server = _Server();
      final recent = RecentRead(server.api, clock: clock);
      final gate = server.gates['/offers/o-1/accept'] = Completer<void>();
      final write = server.api.post('/offers/o-1/accept');
      recent.loaded(recent.begin());
      expect(recent.isFresh, isFalse, reason: 'the accept is still in flight');
      gate.complete();
      await write;
      expect(recent.isFresh, isFalse);

      // Two writes in flight at once (a geofence report and the person's own
      // POST): a read inside both is still never fresh.
      final g1 = server.gates['/attendance/geofence-exit'] = Completer<void>();
      final g2 = server.gates['/offers/o-2/accept'] = Completer<void>();
      final w1 = server.api.post('/attendance/geofence-exit');
      final w2 = server.api.post('/offers/o-2/accept');
      recent.loaded(recent.begin());
      expect(server.api.writeGeneration.isEven, isTrue);
      expect(recent.isFresh, isFalse);
      g1.complete();
      g2.complete();
      await Future.wait([w1, w2]);
    });

    test('the wall clock ends it too (a phone asleep; a device clock moved '
        'back)', () {
      var wall = DateTime.utc(2026, 12, 25, 9);
      final recent = RecentRead(
        _Server().api,
        clock: clock,
        wallClock: () => wall,
      );
      recent.loaded(recent.begin());
      wall = wall.add(const Duration(minutes: 20)); // asleep: monotonic paused
      expect(recent.isFresh, isFalse);
      wall = DateTime.utc(2026, 12, 25, 9);
      recent.loaded(recent.begin());
      wall = wall.subtract(const Duration(hours: 1));
      expect(recent.isFresh, isFalse, reason: 'device clock moved back');
    });

    test('sign-out (or a user/organisation switch) clears it', () async {
      final server = _Server();
      final recent = RecentRead(server.api, clock: clock);
      recent.loaded(recent.begin());
      expect(recent.isFresh, isTrue);
      await server.api.clearTokens();
      expect(recent.isFresh, isFalse);
    });
  });

  group('Staff history', () {
    Future<AttendanceProvider> loaded(
      WidgetTester tester,
      _Server server,
    ) async {
      final attendance = AttendanceProvider(server.api, clock: clock);
      await tester.pump();
      await attendance.loadHistory();
      expect(server.countPath(_history), 1);
      return attendance;
    }

    testWidgets('a screen opening within 10 s reuses the list; after 10 s it '
        'reads again', (tester) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      now += const Duration(seconds: 9);
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 1, reason: 'reused, no request');
      expect(attendance.history, hasLength(2));
      now += const Duration(seconds: 1);
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 2, reason: '10 s: read again');
      attendance.dispose();
    });

    testWidgets('never reused after the person\'s own clock-in or clock-out', (
      tester,
    ) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      await attendance.clockIn('shift-5', qrToken: 'qr');
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 2, reason: 'after clock-in');

      // That fresh read is itself just loaded...
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 2);
      // ...until the next action.
      final before = server.countPath(_history);
      await attendance.clockOut(qrToken: 'qr');
      final afterAction = server.countPath(_history);
      expect(afterAction, before + 1, reason: 'clock-out re-reads history');
      // Its own follow-up read started after the POST ended: that one is
      // fresh, never the copy read before the clock-out.
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), afterAction);
      await server.api.post('/attendance/clock-out', body: {'qrToken': 'qr'});
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), afterAction + 1);
      attendance.dispose();
    });

    testWidgets(
      'a read in flight across the person\'s action is never reused',
      (tester) async {
        final server = _Server();
        final attendance = await loaded(tester, server);
        now += const Duration(seconds: 11);
        final gate = server.gates[_history] = Completer<void>();
        final opening = attendance.loadHistory(reuseRecent: true);
        await tester.pump();
        await server.api.post('/attendance/check-in', body: {'shiftId': 's'});
        server.gates.clear();
        gate.complete();
        await opening;
        await attendance.loadHistory(reuseRecent: true);
        expect(server.countPath(_history), 3);
        attendance.dispose();
      },
    );

    testWidgets('pull-to-refresh always reads, even within 10 s', (
      tester,
    ) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      await attendance.loadHistory(full: true);
      await attendance.loadHistory(full: true, reuseRecent: true);
      expect(server.countPath(_history), 3);
      attendance.dispose();
    });

    testWidgets('a realtime event naming history: never reused, even while '
        'its read is in flight', (tester) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      final gate = server.gates[_history] = Completer<void>();
      // What RealtimeConnectionService sends for `attendance.changed`.
      final event = attendance.loadHistory(
        silent: true,
        background: true,
        afterInFlight: true,
      );
      await tester.pump();
      final opening = attendance.loadHistory(reuseRecent: true);
      await tester.pump();
      expect(server.countPath(_history), 3, reason: 'event + its own read');
      server.gates.clear();
      gate.complete();
      await Future.wait([event, opening]);
      attendance.dispose();
    });

    testWidgets('a failed read is never reused over', (tester) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      server.failing.add(_history);
      await attendance.loadHistory(silent: true);
      expect(attendance.historyLoadError, isNotNull);
      server.failing.clear();
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 3);
      expect(attendance.historyLoadError, isNull);
      attendance.dispose();
    });

    testWidgets('sign-out clears it', (tester) async {
      final server = _Server();
      final attendance = await loaded(tester, server);
      await server.api.clearTokens();
      await attendance.loadHistory(reuseRecent: true);
      expect(server.countPath(_history), 2);
      attendance.dispose();
    });

    testWidgets('History tab re-mounted within 10 s: one read; after 10 s: '
        'another', (tester) async {
      final server = _Server();
      final attendance = AttendanceProvider(server.api, clock: clock);
      final offers = OffersProvider(server.api);
      Widget app(bool history) => MultiProvider(
        providers: [
          ChangeNotifierProvider.value(value: attendance),
          ChangeNotifierProvider.value(value: offers),
        ],
        child: MaterialApp(
          theme: buildLightTheme(),
          home: history ? const HistoryScreen() : const SizedBox(),
        ),
      );
      await tester.pumpWidget(app(true));
      await tester.pumpAndSettle();
      expect(server.countPath(_history), 1);
      await tester.pumpWidget(app(false));
      now += const Duration(seconds: 5);
      await tester.pumpWidget(app(true));
      await tester.pumpAndSettle();
      expect(server.countPath(_history), 1, reason: 'reused');
      expect(attendance.history, hasLength(2));
      expect(attendance.isLoadingHistory, isFalse);
      await tester.pumpWidget(app(false));
      now += const Duration(seconds: 10);
      await tester.pumpWidget(app(true));
      await tester.pumpAndSettle();
      expect(server.countPath(_history), 2);
      await tester.pumpWidget(const SizedBox());
    });
  });

  testWidgets('History tab opened on a reused EMPTY history shows the empty '
      'state, never a spinner', (tester) async {
    final server = _Server()..emptyHistory = true;
    final attendance = AttendanceProvider(server.api, clock: clock);
    final offers = OffersProvider(server.api);
    await tester.pump();
    await attendance.loadHistory(); // e.g. the clock screen, just now
    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider.value(value: attendance),
          ChangeNotifierProvider.value(value: offers),
        ],
        child: MaterialApp(theme: buildLightTheme(), home: const HistoryScreen()),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(server.countPath(_history), 1, reason: 'reused');
    expect(find.text('No approved shifts yet'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  group('Shift team', () {
    const team = 'GET /attendance/me/shift/shift-1/team';

    testWidgets('reused for the same shift within 10 s; another shift, the '
        'timer, an attendance event or an action read again', (tester) async {
      final server = _Server();
      final attendance = AttendanceProvider(server.api, clock: clock);
      await tester.pump();
      await attendance.loadTeam('shift-1');
      final rows = await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(rows.single.displayName, 'Sam');
      expect(server.count(team), 1, reason: 'reused');

      await attendance.loadTeam('shift-2', reuseRecent: true);
      expect(server.countPath('/attendance/me/shift/shift-2/team'), 1);
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 2, reason: 'one shift kept at a time');

      await attendance.loadTeam('shift-1', background: true); // timer
      expect(server.count(team), 3);
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 3, reason: 'the timer read is fresh');

      await attendance.refreshActive(
        silent: true,
        background: true,
        afterInFlight: true,
      );
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 4, reason: 'attendance event');

      await attendance.clockOut(qrToken: 'qr');
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 5, reason: "the person's own action");

      // A notification tap's reconcile (not marked, not afterInFlight).
      await attendance.refreshActive(silent: true);
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 6, reason: 'attendance re-read');

      now += const Duration(seconds: 10);
      await attendance.loadTeam('shift-1', reuseRecent: true);
      expect(server.count(team), 7, reason: '10 s');
      attendance.dispose();
    });
  });

  group('Notifications inbox', () {
    const list = 'GET /notifications';

    testWidgets(
      'the inbox re-opened within 10 s reuses the list; marking read, '
      'a new notification or 10 s read again',
      (tester) async {
        final server = _Server();
        final notifications = NotificationsProvider(server.api, clock: clock);
        await tester.pump(); // first unread count (1)
        await notifications.load();
        await notifications.load(reuseRecent: true);
        expect(server.count(list), 1, reason: 'reused');

        await notifications.markRead('n-0');
        expect(server.count(list), 2, reason: 'mark read re-reads');
        await notifications.load(reuseRecent: true);
        expect(server.count(list), 2, reason: 'read after the action');

        // Realtime `notification.created`.
        server.unread = 2;
        await notifications.refreshUnreadCount(background: true);
        await notifications.load(reuseRecent: true);
        expect(server.count(list), 3, reason: 'event names the inbox');

        // A badge poll that sees a different count.
        server.unread = 3;
        await notifications.pollUnreadCount(background: true);
        await notifications.load(reuseRecent: true);
        expect(server.count(list), 4, reason: 'count changed');

        // A push arrival reads (and so stops the reuse of older copies).
        await notifications.load(background: true);
        expect(server.count(list), 5);

        now += const Duration(seconds: 10);
        await notifications.load(reuseRecent: true);
        expect(server.count(list), 6, reason: '10 s');
        notifications.dispose();
      },
    );

    testWidgets('a slow read finishing after the mark-read reload never puts '
        'the older list back, and is never reused', (tester) async {
      final server = _Server();
      final notifications = NotificationsProvider(server.api, clock: clock);
      await tester.pump();
      final gate = server.gates['/notifications'] = Completer<void>();
      final pushRead = notifications.load(background: true); // still unread
      await tester.pump();
      server.gates.clear();
      server.firstUnread = false;
      await notifications.markRead('n-0'); // POST, then its own read
      expect(notifications.notifications.single.isUnread, isFalse);
      gate.complete();
      await pushRead;
      expect(
        notifications.notifications.single.isUnread,
        isFalse,
        reason: 'the older response is dropped',
      );
      final reads = server.count(list);
      await notifications.load(reuseRecent: true);
      expect(server.count(list), reads, reason: 'the newest read is reused');
      notifications.dispose();
    });

    testWidgets('NotificationsScreen re-opened within 10 s: no second read', (
      tester,
    ) async {
      final server = _Server();
      final notifications = NotificationsProvider(server.api, clock: clock);
      Widget app(bool open) => ChangeNotifierProvider.value(
        value: notifications,
        child: MaterialApp(
          theme: buildLightTheme(),
          home: open ? const NotificationsScreen() : const SizedBox(),
        ),
      );
      await tester.pumpWidget(app(true));
      await tester.pumpAndSettle();
      expect(server.count(list), 1);
      await tester.pumpWidget(app(false));
      now += const Duration(seconds: 3);
      await tester.pumpWidget(app(true));
      await tester.pumpAndSettle();
      expect(server.count(list), 1);
      expect(find.text('New shift offer'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      notifications.dispose();
    });
  });

  group('Venue Manager Sent Shifts', () {
    const all = 'GET /shifts/sent?view=all&page=1&limit=50';
    const pending = 'GET /shifts/sent?view=pending&page=1&limit=50';

    Future<VenueManagerProvider> loaded(_Server server) async {
      final provider = VenueManagerProvider(server.api, 'user-1', clock: clock);
      await provider.refresh();
      expect(provider.updatedAt, isNotNull);
      return provider;
    }

    testWidgets('coming back within 10 s keeps the rows; the timer, an action '
        'or 10 s read again', (tester) async {
      final server = _Server();
      final provider = await loaded(server);
      await provider.pollSentView(background: false, reuseRecent: true);
      expect(server.count(all), 0, reason: 'the full refresh just read it');

      await provider.pollSentView(); // the timer
      expect(server.count(all), 1);
      await provider.pollSentView(background: false, reuseRecent: true);
      expect(server.count(all), 1);

      await server.api.post('/shifts/request', body: {'x': 1});
      await provider.pollSentView(background: false, reuseRecent: true);
      expect(server.count(all), 2, reason: "the manager's own action");

      now += const Duration(seconds: 10);
      await provider.pollSentView(background: false, reuseRecent: true);
      expect(server.count(all), 3, reason: '10 s');
      provider.dispose();
    });

    testWidgets('a 403 on the poll clears every list and the reuse', (
      tester,
    ) async {
      final server = _Server();
      final provider = await loaded(server);
      server.forbidden.add('/shifts/sent');
      await expectLater(provider.pollSentView(), throwsA(isA<ApiException>()));
      expect(provider.sentShifts, isEmpty);
      expect(provider.updatedAt, isNull);
      server.forbidden.clear();
      await provider.refresh();
      final reads = server.count(all);
      await server.api.clearTokens();
      await provider.pollSentView(background: false, reuseRecent: true);
      expect(server.count(all), reads + 1);
      provider.dispose();
    });

    testWidgets('re-selecting a tab within 10 s keeps its rows; a realtime '
        'refresh or sign-out reads again', (tester) async {
      final server = _Server();
      final provider = await loaded(server);
      await provider.selectSentView('pending');
      final fullReads = server.count(
        'GET /shifts/sent?view=pending&page=1&limit=100',
      );
      expect(fullReads, 1);
      await provider.selectSentView('all');
      await provider.selectSentView('pending');
      expect(server.count(pending), 0, reason: 'reused');

      // A realtime venue event runs the full refresh.
      await provider.refresh(silent: true, background: true);
      await provider.selectSentView('all');
      await provider.selectSentView('pending');
      expect(server.count(pending), 0, reason: 'the refresh just read it');

      await server.api.clearTokens();
      await provider.selectSentView('all');
      await provider.selectSentView('pending');
      expect(server.count(pending), 1, reason: 'signed out');
      provider.dispose();
    });
  });
}

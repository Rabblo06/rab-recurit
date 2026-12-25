import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/venue_manager/shift_report_screen.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/venue_manager/report_lists.dart';
import 'package:rab_staff/features/venue_manager/sent_shifts_screen.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_screens.dart';

import 'support/biometric_test_support.dart';

/// BUG-022: in the Venue Manager app, a 403 (permission lost) on one tab's
/// own first load used to clear only that tab's error line; every other
/// list (shifts, offers, the other Sent Shifts tabs, counts, reports) stayed
/// on screen until the next full read. A 403 now clears every list and
/// shows the existing permission-denied state, whichever tab hit it.
class _Server {
  final log = <String>[];

  /// A request whose `path?query` contains any of these answers 403.
  final Set<String> forbidden = {};

  /// A request whose `path?query` contains any of these answers 503.
  final Set<String> failing = {};

  /// A request whose `path?query` contains a key waits for its completer.
  final Map<String, Completer<void>> gates = {};

  final DateTime base = DateTime.utc(2026, 10, 1, 12);

  Map<String, dynamic> sentRow(int i) => {
    'id': 'sent-$i',
    'status': 'offered',
    'roleName': 'Bartender',
    'venueName': 'Venue $i',
    'statusLabel': 'Offers sent',
    'startsAt': '2026-11-0${1 + i}T18:00:00Z',
    'endsAt': '2026-11-0${1 + i}T23:00:00Z',
    'requiredCount': 2,
    'submittedAt': base.subtract(Duration(minutes: i)).toIso8601String(),
    'offerCounts': {'sent': 2, 'pending': 2, 'accepted': 0, 'confirmed': 0},
    'filters': ['pending'],
    'counters': {'sent': true, 'accepted': false, 'confirmed': false},
  };

  Map<String, dynamic> report(String id) {
    final day = DateTime(DateTime.now().year, DateTime.now().month, 4, 12);
    return {
      'shiftId': id,
      'roleName': 'Bartender $id',
      'venueName': 'The Riverside Hotel',
      'startsAt': day.toIso8601String(),
      'endsAt': day.add(const Duration(hours: 8)).toIso8601String(),
      'shiftStatus': 'confirmed',
      'requiredCount': 2,
      'filledCount': 2,
      'staffCount': 2,
      'clockedOut': 2,
      'noShows': 0,
      'reportStatus': 'pending',
      'lifecycle': {
        'displayStatus': 'needs_review',
        'displayLabel': 'Needs review',
        'actionExpiresAt': day.toIso8601String(),
        'needsAttendanceReview': true,
      },
    };
  }

  late final api = ApiClient(
    httpClient: MockClient((r) async {
      final path = r.url.path.replaceFirst('/rest/v1', '');
      final target = r.url.query.isEmpty ? path : '$path?${r.url.query}';
      log.add(target);
      for (final gate in [
        for (final e in gates.entries)
          if (target.contains(e.key)) e.value,
      ]) {
        await gate.future;
      }
      if (forbidden.any(target.contains)) {
        return http.Response('{"message":"Forbidden"}', 403);
      }
      if (failing.any(target.contains)) {
        return http.Response('{"message":"Unavailable"}', 503);
      }
      final q = r.url.queryParameters;
      Object body;
      switch (path) {
        case '/auth/me':
          body = {
            ...fakeUserJson(),
            'roles': ['venue_manager'],
          };
        case '/auth/capabilities':
          body = {
            'schedule.view': true,
            'venue.view': true,
            'staff.view': false,
            'report.view': true,
            'offer.send': false,
          };
        case '/shifts':
          body = {
            'data': [
              {
                'id': 'shift-1',
                'createdBy': 'user-1',
                'venueId': 'venue-1',
                'jobRoleId': 'role-1',
                'startsAt': DateTime.now()
                    .add(const Duration(days: 1))
                    .toIso8601String(),
                'endsAt': DateTime.now()
                    .add(const Duration(days: 1, hours: 6))
                    .toIso8601String(),
                'requiredCount': 2,
                'filledCount': 1,
                'status': 'partially_filled',
              },
            ],
            'total': 1,
          };
        case '/venues':
          body = {
            'data': [
              {'id': 'venue-1', 'name': 'The Riverside Hotel'},
            ],
            'total': 1,
          };
        case '/job-roles':
          body = {
            'data': [
              {'id': 'role-1', 'name': 'Bartender'},
            ],
            'total': 1,
          };
        case '/offers':
          body = {
            'data': [
              {
                'id': 'offer-1',
                'shiftId': 'shift-1',
                'status': 'manager_confirmed',
                'sentAt': base.toIso8601String(),
                'expiresAt': base
                    .add(const Duration(days: 1))
                    .toIso8601String(),
                'startsAt': base.add(const Duration(days: 2)).toIso8601String(),
                'endsAt': base
                    .add(const Duration(days: 2, hours: 6))
                    .toIso8601String(),
                'venueName': 'The Riverside Hotel',
                'roleName': 'Bartender',
                'staffProfileId': 'staff-1',
                'staffName': 'Test Staff',
                'payRatePence': 1500,
                'estimatedPayPence': 9000,
              },
            ],
            'total': 1,
          };
        case '/shifts/sent':
          final rows = [for (var i = 0; i < 2; i++) sentRow(i)];
          body = {
            'data': rows,
            'total': rows.length,
            'view': q['view'] ?? 'all',
            'counts': {'all': 2, 'pending': 2, 'submitted': 2},
          };
        case '/attendance/report/shifts':
          final rows = [report('report-a'), report('report-b')];
          body = {'data': rows, 'total': rows.length};
        case final p when p.startsWith('/attendance/report/shift/'):
          final id = p.split('/').last;
          final row = report(id);
          body = {
            'shiftId': id,
            'roleName': row['roleName'],
            'venueName': row['venueName'],
            'startsAt': row['startsAt'],
            'endsAt': row['endsAt'],
            'reportStatus': 'pending',
            'staff': [
              {
                'staffProfileId': '$id-0',
                'staffName': 'Team member',
                'roleName': 'Bartender',
                'assignmentStatus': 'completed',
                'scheduledBreakMinutes': 0,
                'attendanceReviewed': false,
              },
            ],
          };
        default:
          return http.Response('not found', 404);
      }
      return http.Response(jsonEncode(body), 200);
    }),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, String> secureStore;
  setUp(() {
    secureStore = {};
    stubSecureStorageChannel(secureStore);
  });
  tearDown(clearSecureStorageChannel);

  /// A provider after one good full read: every list holds rows.
  Future<(VenueManagerProvider, _Server)> loaded() async {
    final server = _Server();
    final p = VenueManagerProvider(server.api, 'user-1');
    addTearDown(p.dispose);
    await p.refresh();
    expect(p.error, isNull);
    expect(p.events, isNotEmpty);
    expect(p.offers, isNotEmpty);
    expect(p.sentShifts, isNotEmpty);
    expect(p.sentCounts, isNotEmpty);
    expect(p.currentReportCount, isNotNull);
    return (p, server);
  }

  /// Lets the fake server's answers run until [done] holds.
  Future<void> until(bool Function() done) async {
    for (var i = 0; i < 50 && !done(); i++) {
      await pumpEventQueue();
    }
    expect(done(), isTrue);
  }

  void expectEverythingCleared(VenueManagerProvider p) {
    expect(p.error, isNotNull, reason: 'the permission-denied state shows');
    expect(p.loading, isFalse);
    expect(p.updatedAt, isNull);
    expect(p.events, isEmpty);
    expect(p.offers, isEmpty);
    expect(p.sentShifts, isEmpty);
    for (final view in ['pending', 'accepted', 'confirmed', 'declined']) {
      expect(p.sentRows(view), isNull, reason: view);
    }
    expect(p.sentViewErrors, isEmpty);
    expect(p.sentCounts, isEmpty);
    expect(p.venues, isEmpty);
    expect(p.jobRoles, isEmpty);
    expect(p.capabilities, isEmpty);
    expect(p.currentReportCount, isNull);
    expect(p.historyReportCount, isNull);
    expect(p.refreshFailed, isFalse);
  }

  group('Sent Shifts tab first load', () {
    test(
      'a 403 clears every list, not only that tab (the BUG-022 repro)',
      () async {
        final (p, server) = await loaded();
        // Another tab was opened earlier, while the permission still held.
        await p.selectSentView('accepted');
        expect(p.sentRows('accepted'), isNotEmpty);
        server.forbidden.add('view=pending');
        await p.selectSentView('pending');
        expectEverythingCleared(p);
      },
    );

    test('a 403 also ends the 10 s Sent Shifts reuse (owner M2), so nothing '
        'read before the refusal is reused after it', () async {
      final (p, server) = await loaded();
      await p.selectSentView('accepted');
      expect(p.sentReuseFresh('all'), isTrue);
      expect(p.sentReuseFresh('accepted'), isTrue);
      server.forbidden.add('view=pending');
      await p.selectSentView('pending');
      expectEverythingCleared(p);
      for (final view in ['all', 'accepted', 'pending']) {
        expect(p.sentReuseFresh(view), isFalse, reason: view);
      }
      // Permission back, Retry: re-opening a tab read before the refusal is
      // sent to the server again, never answered from memory.
      server.forbidden.clear();
      await p.refresh();
      expect(p.error, isNull);
      final from = server.log.length;
      await p.selectSentView('accepted');
      expect(
        server.log.skip(from),
        contains(startsWith('/shifts/sent?view=accepted')),
      );
      expect(p.sentRows('accepted'), isNotEmpty);
    });

    test('a 503 (an outage, not a refusal) keeps the other lists and shows '
        'only that tab\'s error', () async {
      final (p, server) = await loaded();
      server.failing.add('view=pending');
      await p.selectSentView('pending');
      expect(p.error, isNull);
      expect(p.updatedAt, isNotNull);
      expect(p.events, isNotEmpty);
      expect(p.sentShifts, isNotEmpty);
      expect(p.sentRows('pending'), isNull);
      expect(p.sentViewErrors['pending'], isNotNull);
    });

    test('a refresh still in flight when the 403 lands never re-applies its '
        'rows, and loading ends', () async {
      final (p, server) = await loaded();
      // A pull-to-refresh is out; its shift list read is held back so it
      // answers (200) only after the tab's refusal.
      final shifts = server.gates['/shifts?page'] = Completer<void>();
      final refresh = p.refresh();
      await pumpEventQueue();
      expect(p.loading, isTrue);
      expect(server.log, contains(startsWith('/shifts?page')));
      server.forbidden.add('view=pending');
      await p.selectSentView('pending');
      expectEverythingCleared(p);
      shifts.complete();
      await refresh;
      expectEverythingCleared(p);
    });

    test('a refresh dropped at its report-count stage never erases the '
        'permission-denied state (review Medium 1)', () async {
      final (p, server) = await loaded();
      const counts = 'bucket=current&page=1&limit=1';
      final gate = server.gates[counts] = Completer<void>();
      final from = server.log.length;
      final refresh = p.refresh(silent: true);
      await until(() => server.log.skip(from).any((r) => r.contains(counts)));
      server.forbidden.add('view=pending');
      await p.selectSentView('pending');
      expectEverythingCleared(p);
      // The held count read then fails as an outage would.
      server.failing.add('/attendance/report/shifts');
      gate.complete();
      await refresh;
      expectEverythingCleared(p);
    });

    test(
      'a 403 on the refresh\'s own report-count read clears every list',
      () async {
        final (p, server) = await loaded();
        server.forbidden.add('bucket=current&page=1&limit=1');
        await p.refresh(silent: true);
        expectEverythingCleared(p);
      },
    );

    test('a 403 on the first-page poll still clears every list', () async {
      final (p, server) = await loaded();
      server.forbidden.add('/shifts/sent');
      await expectLater(p.pollSentView(), throwsA(isA<ApiException>()));
      expectEverythingCleared(p);
    });

    testWidgets('denial on screen: a 403 on the Pending tab shows the '
        'permission-denied state and no stale rows', (tester) async {
      final server = _Server();
      final p = VenueManagerProvider(server.api, 'user-1');
      addTearDown(p.dispose);
      unawaited(p.refresh());
      await tester.pumpWidget(
        ChangeNotifierProvider<VenueManagerProvider>.value(
          value: p,
          child: MaterialApp(
            theme: buildLightTheme(),
            home: const VenueSentShiftsScreen(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Venue 0'), findsOneWidget);
      server.forbidden.add('view=pending');
      await tester.tap(find.byKey(const Key('sent-view-pending')));
      await tester.pumpAndSettle();
      expect(find.byType(VmError), findsOneWidget);
      expect(find.text('Unable to load'), findsOneWidget);
      expect(find.text('Venue 0'), findsNothing);
      expect(find.text('Venue 1'), findsNothing);
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('History and Reports tabs', () {
    Future<void> mount(
      WidgetTester tester,
      VenueManagerProvider p,
      Widget screen,
    ) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(
        ChangeNotifierProvider<VenueManagerProvider>.value(
          value: p,
          child: MaterialApp(theme: buildLightTheme(), home: screen),
        ),
      );
      await tester.pumpAndSettle();
    }

    Future<(VenueManagerProvider, _Server)> loadedIn(WidgetTester t) async {
      late (VenueManagerProvider, _Server) result;
      await t.runAsync(() async => result = await loaded());
      return result;
    }

    testWidgets('a 403 on the History tab\'s first load clears every list '
        'and shows the permission-denied state', (tester) async {
      final (p, server) = await loadedIn(tester);
      server.forbidden.add('/attendance/report/shifts');
      await mount(tester, p, const VenueHistoryScreen());
      expect(find.byType(VmError), findsOneWidget);
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('denial with rows on screen: a later 403 on History removes '
        'them instead of keeping them with a toast', (tester) async {
      final (p, server) = await loadedIn(tester);
      await mount(tester, p, const VenueHistoryScreen());
      expect(find.byType(VmError), findsNothing);
      expect(find.text('Bartender report-a'), findsWidgets);
      server.forbidden.add('/attendance/report/shifts');
      // A provider refresh (resume, realtime) re-reads History; only the
      // report read is refused, so the refresh itself succeeds first.
      await tester.runAsync(p.refresh);
      // The frame that sees the new refresh arms History's 600 ms debounce.
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 700));
      await tester.pumpAndSettle();
      expect(find.byType(VmError), findsOneWidget);
      expect(find.text('Bartender report-a'), findsNothing);
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a 403 on the Reports list\'s first load clears every list', (
      tester,
    ) async {
      final (p, server) = await loadedIn(tester);
      server.forbidden.add('/attendance/report/shifts');
      await mount(tester, p, const VenueReportsScreen());
      expect(find.byType(VmError), findsOneWidget);
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a 503 on the Reports list keeps every other list', (
      tester,
    ) async {
      final (p, server) = await loadedIn(tester);
      server.failing.add('/attendance/report/shifts');
      await mount(tester, p, const VenueReportsScreen());
      expect(find.byType(VmError), findsNothing);
      expect(p.error, isNull);
      expect(p.events, isNotEmpty);
      expect(p.sentShifts, isNotEmpty);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Screens opened over a tab (review Medium 2)', () {
    Future<(VenueManagerProvider, _Server)> shell(WidgetTester tester) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      // A signed-in Venue Manager (Home reads the user).
      secureStore
        ..['rab.accessToken'] = 'test'
        ..['rab.refreshToken'] = 'test';
      final server = _Server();
      final auth = AuthProvider(
        apiClient: server.api,
        biometricAuthenticator: FakeBiometricAuthenticator(),
      );
      addTearDown(auth.dispose);
      for (var i = 0; i < 20 && auth.user == null; i++) {
        await tester.pumpAndSettle();
      }
      final p = VenueManagerProvider(server.api, 'user-1');
      addTearDown(p.dispose);
      await tester.pumpWidget(
        MultiProvider(
          providers: [
            ChangeNotifierProvider.value(value: auth),
            ChangeNotifierProvider<VenueManagerProvider>.value(value: p),
            ChangeNotifierProvider(
              create: (_) => NotificationsProvider(server.api),
            ),
          ],
          child: MaterialApp(
            theme: buildLightTheme(),
            home: const VenueManagerShell(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(auth.user, isNotNull);
      expect(p.updatedAt, isNotNull);
      return (p, server);
    }

    void openReport(WidgetTester tester) =>
        Navigator.of(tester.element(find.byType(VenueManagerHome))).push(
          MaterialPageRoute<void>(
            builder: (_) => const ShiftReportScreen(shiftId: 'shift-1'),
          ),
        );

    testWidgets('a 403 on a report opened from Home closes it; Home shows '
        'the permission-denied state', (tester) async {
      final (p, server) = await shell(tester);
      server.forbidden.add('/attendance/report/shift/');
      openReport(tester);
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsNothing);
      expect(find.byType(VmError), findsOneWidget);
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a 403 elsewhere closes a report already open with its rows', (
      tester,
    ) async {
      final (p, server) = await shell(tester);
      openReport(tester);
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsOneWidget);
      expect(find.text('Team member'), findsWidgets);
      server.forbidden.add('/shifts/sent');
      await tester.runAsync(() => p.pollSentView().catchError((Object _) {}));
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsNothing);
      expect(find.text('Team member'), findsNothing);
      expect(find.byType(VmError), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an outage on that report keeps it open with its own error', (
      tester,
    ) async {
      final (p, server) = await shell(tester);
      server.failing.add('/attendance/report/shift/');
      openReport(tester);
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsOneWidget);
      expect(p.error, isNull);
      expect(p.events, isNotEmpty);
      await tester.pumpWidget(const SizedBox());
    });
  });
}

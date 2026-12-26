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
import 'package:rab_staff/features/venue_manager/review_staff_report_screen.dart';
import 'package:rab_staff/features/venue_manager/shift_report.dart';
import 'package:rab_staff/features/venue_manager/shift_report_screen.dart';
import 'package:rab_staff/features/venue_manager/shift_staff_screens.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/venue_manager/report_lists.dart';
import 'package:rab_staff/features/venue_manager/report_ui.dart';
import 'package:rab_staff/features/venue_manager/sent_shift.dart';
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

  /// Capabilities the session holds besides the schedule, venue and report
  /// views every test has.
  bool staffView = false, reviewCreate = false;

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

  /// `GET /attendance/report/shift/:id`: one clocked-out seat, not reviewed.
  Map<String, dynamic> detail(String id, {bool reviewed = false}) {
    final row = report(id);
    final day = DateTime.parse(row['startsAt'] as String);
    return {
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
          'scheduledStart': row['startsAt'],
          'scheduledEnd': row['endsAt'],
          'assignmentStatus': 'completed',
          'attendanceId': 'att-$id',
          'attendanceStatus': 'clocked_out',
          'clockInAt': day.toUtc().toIso8601String(),
          'clockOutAt': day
              .add(const Duration(hours: 8))
              .toUtc()
              .toIso8601String(),
          'scheduledBreakMinutes': 0,
          'attendanceVersion': 'v-att-$id',
          'attendanceReviewed': reviewed,
        },
      ],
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
            'staff.view': staffView,
            'report.view': true,
            'review.create': reviewCreate,
            'offer.send': false,
          };
        case '/staff/venue-directory':
          body = {'data': <Object>[], 'total': 3};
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
        case final p when p.contains('/reviews/'):
          body = {'review': null, 'editable': true};
        case final p when p.endsWith('/attendance-review'):
          body = detail(p.split('/')[4], reviewed: true);
        case final p when p.startsWith('/attendance/report/shift/'):
          body = detail(p.split('/').last);
        default:
          return http.Response('not found', 404);
      }
      return http.Response(jsonEncode(body), 200);
    }),
  );
}

/// A provider whose single-report and sent-shift reads wait for the test
/// (the screen can be left while they are out).
class _HeldProvider extends VenueManagerProvider {
  _HeldProvider(super.api, super.userId);
  final held = Completer<void>();

  @override
  Future<ShiftReportDetail> loadReport(
    String shiftId, {
    bool background = false,
  }) async {
    await held.future;
    return super.loadReport(shiftId, background: background);
  }

  @override
  Future<SentShift> loadSentShift(String shiftId) async {
    await held.future;
    return super.loadSentShift(shiftId);
  }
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

    test('a 403 on the refresh\'s staff directory count clears every list '
        '(staff.view held)', () async {
      final (p, server) = await loaded();
      server.staffView = true;
      server.forbidden.add('/staff/venue-directory');
      await p.refresh(silent: true);
      expectEverythingCleared(p);
    });

    test(
      'a 503 on that directory count keeps every list and says so',
      () async {
        final (p, server) = await loaded();
        server.staffView = true;
        server.failing.add('/staff/venue-directory');
        await p.refresh(silent: true);
        expect(p.error, isNull);
        expect(p.directoryError, isNotNull);
        expect(p.events, isNotEmpty);
        expect(p.sentShifts, isNotEmpty);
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
      // History's own full read (limit 100); the refresh's count reads
      // (limit 1) still answer, so the refresh itself succeeds first.
      server.forbidden.add('bucket=history&page=1&limit=100');
      // A provider refresh (resume, realtime) re-reads History.
      final losses = p.permissionLosses;
      await tester.runAsync(p.refresh);
      expect(p.error, isNull, reason: 'the refresh itself succeeded');
      expect(p.permissionLosses, losses);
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
    Future<(VenueManagerProvider, _Server)> shell(
      WidgetTester tester, {
      void Function(_Server server)? configure,
      VenueManagerProvider Function(ApiClient api)? provider,
    }) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      // A signed-in Venue Manager (Home reads the user).
      secureStore
        ..['rab.accessToken'] = 'test'
        ..['rab.refreshToken'] = 'test';
      final server = _Server();
      configure?.call(server);
      final auth = AuthProvider(
        apiClient: server.api,
        biometricAuthenticator: FakeBiometricAuthenticator(),
      );
      addTearDown(auth.dispose);
      for (var i = 0; i < 20 && auth.user == null; i++) {
        await tester.pumpAndSettle();
      }
      final p =
          provider?.call(server.api) ??
          VenueManagerProvider(server.api, 'user-1');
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

    ShiftReportDetail reportOf(_Server server) =>
        ShiftReportDetail.fromJson(server.detail('shift-1'));

    void open(WidgetTester tester, Widget screen) => Navigator.of(
      tester.element(find.byType(VenueManagerHome)),
    ).push(MaterialPageRoute<void>(builder: (_) => screen));

    /// A 403 on another read (the Sent Shifts poll), outside the screen.
    Future<void> refuseElsewhere(
      WidgetTester tester,
      VenueManagerProvider p,
      _Server server,
    ) async {
      server.forbidden.add('/shifts/sent');
      await tester.runAsync(() => p.pollSentView().catchError((Object _) {}));
      server.forbidden.remove('/shifts/sent');
    }

    testWidgets('without review.create the review tab sends no request and '
        'the screen stays open (re-review Medium)', (tester) async {
      final (p, server) = await shell(tester);
      // As the server guards it: REVIEW_CREATE on the review read.
      server.forbidden.add('/reviews/');
      final report = reportOf(server);
      open(
        tester,
        ReviewStaffReportScreen(
          report: report,
          row: report.staff.first,
          initialReview: true,
        ),
      );
      await tester.pumpAndSettle();
      expect(server.log.where((r) => r.contains('/reviews/')), isEmpty);
      expect(find.byType(ReviewStaffReportScreen), findsOneWidget);
      expect(
        find.byKey(const Key('staff-review-not-permitted')),
        findsOneWidget,
      );
      expect(
        tester
            .widget<ReportButton>(
              find.byKey(const Key('save-performance-review')),
            )
            .onPressed,
        isNull,
        reason: 'no dead Save button without review.create',
      );
      expect(p.error, isNull);
      expect(p.events, isNotEmpty);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('with review.create the review is read once, as before', (
      tester,
    ) async {
      final (p, server) = await shell(
        tester,
        configure: (s) => s.reviewCreate = true,
      );
      final report = reportOf(server);
      open(
        tester,
        ReviewStaffReportScreen(
          report: report,
          row: report.staff.first,
          initialReview: true,
        ),
      );
      await tester.pumpAndSettle();
      expect(server.log.where((r) => r.contains('/reviews/')), hasLength(1));
      expect(find.byKey(const Key('staff-review-not-permitted')), findsNothing);
      expect(p.error, isNull);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an action that finishes after a 403 closed its screen never '
        'pops the tab\'s own page (re-review Low 1)', (tester) async {
      final (p, server) = await shell(
        tester,
        configure: (s) => s.reviewCreate = true,
      );
      final report = reportOf(server);
      open(
        tester,
        ReviewStaffReportScreen(report: report, row: report.staff.first),
      );
      await tester.pumpAndSettle();
      final gate = server.gates['/attendance-review'] = Completer<void>();
      await tester.tap(find.byKey(const Key('mark-attendance-reviewed')));
      await tester.pump();
      await refuseElsewhere(tester, p, server);
      await tester.pump(); // the shell closes the screen
      gate.complete(); // the review POST answers while it closes
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      expect(find.byType(ReviewStaffReportScreen), findsNothing);
      expect(find.byType(VenueManagerHome), findsOneWidget);
      expect(find.byType(VmError), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a bottom sheet open when the 403 lands is closed too', (
      tester,
    ) async {
      final (p, server) = await shell(tester);
      open(tester, const VenueSentShiftsScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Filter shifts'));
      await tester.pumpAndSettle();
      expect(find.text('Show shifts'), findsOneWidget);
      await refuseElsewhere(tester, p, server);
      await tester.pumpAndSettle();
      expect(find.text('Show shifts'), findsNothing);
      expect(find.byType(VenueSentShiftsScreen), findsNothing);
      expect(find.byType(VmError), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a dialog open on the root navigator when the 403 lands is '
        'closed too', (tester) async {
      final (p, server) = await shell(tester);
      unawaited(
        showDialog<void>(
          context: tester.element(find.byType(VenueManagerHome)),
          builder: (_) => const AlertDialog(content: Text('Root dialog')),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Root dialog'), findsOneWidget);
      await refuseElsewhere(tester, p, server);
      await tester.pumpAndSettle();
      expect(find.text('Root dialog'), findsNothing);
      expect(find.byType(VmError), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Send Shift closed by a 403 does not re-read behind the '
        'denial (re-review Low 2)', (tester) async {
      final (p, server) = await shell(tester);
      open(tester, const VenueSentShiftsScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Send Shift'));
      await tester.pumpAndSettle();
      final from = server.log.length;
      await refuseElsewhere(tester, p, server);
      await tester.pumpAndSettle();
      expect(
        server.log.skip(from).where((r) => r == '/auth/capabilities'),
        isEmpty,
      );
      expect(p.error, isNotNull);
      expect(find.byType(VmError), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a 403 that arrives after the report screen was left still '
        'clears every list (re-review Low 4)', (tester) async {
      late _HeldProvider held;
      final (p, server) = await shell(
        tester,
        provider: (api) => held = _HeldProvider(api, 'user-1'),
      );
      server.forbidden.add('/attendance/report/shift/shift-1');
      open(tester, const ShiftReportScreen(shiftId: 'shift-1'));
      // Its read is held, so it shows a spinner: bounded pumps, not settle.
      await tester.pump(const Duration(milliseconds: 500));
      Navigator.of(tester.element(find.byType(ShiftReportScreen))).pop();
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byType(ShiftReportScreen), findsNothing);
      held.held.complete();
      await tester.pumpAndSettle();
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the same for the sent-shift detail (re-review Low 4)', (
      tester,
    ) async {
      late _HeldProvider held;
      final (p, server) = await shell(
        tester,
        provider: (api) => held = _HeldProvider(api, 'user-1'),
      );
      server.forbidden.add('/shifts/sent/sent-0');
      open(tester, const VenueSentShiftDetail(shiftId: 'sent-0'));
      // Its read is held, so it shows a spinner: bounded pumps, not settle.
      await tester.pump(const Duration(milliseconds: 500));
      Navigator.of(tester.element(find.byType(VenueSentShiftDetail))).pop();
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byType(VenueSentShiftDetail), findsNothing);
      held.held.complete();
      await tester.pumpAndSettle();
      expectEverythingCleared(p);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('File downloads (re-review Low 3)', () {
    Future<int> storageAnswer(int status) async {
      final api = ApiClient(
        httpClient: MockClient((r) async {
          if (r.url.host == 'storage.example.test') {
            return http.Response('denied', status);
          }
          return http.Response(
            '',
            302,
            headers: {'location': 'https://storage.example.test/f?sig=1'},
          );
        }),
      );
      try {
        await api.downloadFile('/files/file-1/download');
      } on ApiException catch (e) {
        return e.statusCode;
      }
      fail('the download should have failed');
    }

    test('a storage refusal (an expired presigned URL) is a bad gateway, not '
        'a lost permission', () async {
      expect(await storageAnswer(403), 502);
      expect(await storageAnswer(500), 502);
    });

    test('a file missing from storage is still "not found"', () async {
      expect(await storageAnswer(404), 404);
    });
  });
}

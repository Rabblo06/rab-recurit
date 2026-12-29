import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/venue_manager/shift_report_screen.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_screens.dart';

import 'support/biometric_test_support.dart';

/// BUG-027: a revocation that shows up only in `/auth/capabilities` (the
/// refresh answers 200 with `report.view` now false, and no read is refused
/// with a 403) used to leave a report screen already open showing its rows,
/// and kept the Reports/History totals. Losing a capability held before now
/// closes every screen opened over a tab, as a 403 does (BUG-022).
class _Server {
  /// The capabilities the next `/auth/capabilities` read answers.
  final caps = <String, bool>{
    'schedule.view': true,
    'venue.view': true,
    'staff.view': false,
    'report.view': true,
    'review.create': false,
    'offer.send': false,
  };

  /// When set, `/shifts` answers 500: a list read after the capabilities
  /// read fails without a 403.
  bool failShifts = false;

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

  Map<String, dynamic> detail(String id) {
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
          'attendanceReviewed': false,
        },
      ],
    };
  }

  late final api = ApiClient(
    httpClient: MockClient((r) async {
      final path = r.url.path.replaceFirst('/rest/v1', '');
      final q = r.url.queryParameters;
      Object body;
      switch (path) {
        case '/auth/me':
          body = {
            ...fakeUserJson(),
            'roles': ['venue_manager'],
          };
        case '/auth/capabilities':
          body = Map<String, bool>.of(caps);
        case '/staff/venue-directory':
          body = {'data': <Object>[], 'total': 3};
        case '/shifts':
          if (failShifts) return http.Response('{}', 500);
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
          body = {'data': <Object>[], 'total': 0};
        case '/shifts/sent':
          body = {
            'data': <Object>[],
            'total': 0,
            'view': q['view'] ?? 'all',
            'counts': {'all': 0},
          };
        case '/attendance/report/shifts':
          final rows = [report('report-a'), report('report-b')];
          body = {'data': rows, 'total': rows.length};
        case final p when p.contains('/reviews/'):
          body = {'review': null, 'editable': true};
        case final p when p.startsWith('/attendance/report/shift/'):
          body = detail(p.split('/').last);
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

  group('provider', () {
    Future<(VenueManagerProvider, _Server)> loaded() async {
      final server = _Server();
      final p = VenueManagerProvider(server.api, 'user-1');
      addTearDown(p.dispose);
      await p.refresh();
      expect(p.error, isNull);
      expect(p.allows('report.view'), isTrue);
      expect(p.currentReportCount, 2);
      expect(p.historyReportCount, 2);
      return (p, server);
    }

    test('report.view gone on a 200 refresh counts as a permission loss '
        'and drops the report totals (the BUG-027 repro)', () async {
      final (p, server) = await loaded();
      final before = p.permissionLosses;
      server.caps['report.view'] = false;
      await p.refresh();
      expect(p.permissionLosses, before + 1);
      expect(p.allows('report.view'), isFalse);
      expect(p.currentReportCount, isNull);
      expect(p.historyReportCount, isNull);
      // Still allowed to see schedules: those lists are re-read, not denied.
      expect(p.error, isNull);
      expect(p.events, isNotEmpty);
    });

    test('the loss still counts and the totals still go when a later list '
        'read fails without a 403 (5xx)', () async {
      final (p, server) = await loaded();
      final before = p.permissionLosses;
      server.caps['report.view'] = false;
      server.failShifts = true;
      await p.refresh();
      expect(p.permissionLosses, before + 1);
      expect(p.allows('report.view'), isFalse);
      expect(p.currentReportCount, isNull);
      expect(p.historyReportCount, isNull);
      // A plain refresh failure: the non-blocking notice, not a denial.
      expect(p.refreshFailed, isTrue);
      expect(p.error, isNull);
    });

    test('any capability held before and now gone counts', () async {
      final (p, server) = await loaded();
      server.caps['offer.send'] = true;
      await p.refresh();
      final before = p.permissionLosses;
      server.caps['offer.send'] = false;
      await p.refresh();
      expect(p.permissionLosses, before + 1);
    });

    test('the same capabilities, or one gained, close nothing', () async {
      final (p, server) = await loaded();
      final before = p.permissionLosses;
      await p.refresh();
      expect(p.permissionLosses, before);
      server.caps['staff.view'] = true;
      await p.refresh();
      expect(p.permissionLosses, before);
      expect(p.userCount, 3);
    });
  });

  group('screens opened over a tab', () {
    Future<(VenueManagerProvider, _Server)> shell(WidgetTester tester) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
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

    Future<void> openReport(WidgetTester tester) async {
      Navigator.of(tester.element(find.byType(VenueManagerHome))).push(
        MaterialPageRoute<void>(
          builder: (_) => const ShiftReportScreen(shiftId: 'shift-1'),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsOneWidget);
      expect(find.text('Team member'), findsWidgets);
    }

    testWidgets('report.view revoked with no 403 closes an open report and '
        'its rows', (tester) async {
      final (p, server) = await shell(tester);
      await openReport(tester);
      server.caps['report.view'] = false;
      await tester.runAsync(() => p.refresh(silent: true));
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsNothing);
      expect(find.text('Team member'), findsNothing);
      expect(p.allows('report.view'), isFalse);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a dialog open over the report is closed too', (tester) async {
      final (p, server) = await shell(tester);
      await openReport(tester);
      showDialog<void>(
        context: tester.element(find.byType(ShiftReportScreen)),
        builder: (_) => const AlertDialog(content: Text('Held dialog')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Held dialog'), findsOneWidget);
      server.caps['report.view'] = false;
      await tester.runAsync(() => p.refresh(silent: true));
      await tester.pumpAndSettle();
      expect(find.text('Held dialog'), findsNothing);
      expect(find.byType(ShiftReportScreen), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a refresh with the same capabilities keeps it open', (
      tester,
    ) async {
      final (p, _) = await shell(tester);
      await openReport(tester);
      await tester.runAsync(() => p.refresh(silent: true));
      await tester.pumpAndSettle();
      expect(find.byType(ShiftReportScreen), findsOneWidget);
      expect(find.text('Team member'), findsWidgets);
      await tester.pumpWidget(const SizedBox());
    });
  });
}

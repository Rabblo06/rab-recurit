import 'dart:io';
import 'dart:ui' as ui;
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/widgets/history_period.dart';
import 'package:rab_staff/features/venue_manager/report_lists.dart';
import 'package:rab_staff/features/venue_manager/shift_report.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';
import 'support/biometric_test_support.dart';

ReportSummary summary(
  String id,
  DateTime date, {
  bool review = false,
  bool? allReviewed,
}) => ReportSummary.fromJson({
      'shiftId': id,
      'roleName': 'Bartender $id',
      'venueName': 'The Riverside Hotel',
      'startsAt': date.toIso8601String(),
      'endsAt': date.add(const Duration(hours: 8)).toIso8601String(),
      'shiftStatus': 'confirmed',
      'requiredCount': 2,
      'filledCount': 2,
      'staffCount': 2,
      'clockedOut': 2,
      'noShows': 0,
      'reportStatus': 'pending',
      'allStaffReviewed': ?allReviewed,
      if (allReviewed != null) 'reviewsRemaining': allReviewed ? 0 : 1,
      'lifecycle': {
        'displayStatus': review ? 'needs_review' : 'waiting_clock_in',
        'displayLabel': review ? 'Needs review' : 'Waiting for clock-in',
        'actionExpiresAt': date.toIso8601String(),
        'needsAttendanceReview': review,
      },
    });

class HistoryFixture extends VenueManagerProvider {
  HistoryFixture()
    : super(
        ApiClient(
          httpClient: MockClient((_) async => http.Response('{}', 404)),
        ),
        'fixture',
      ) {
    loading = false;
    capabilities = {'report.view': true};
    updatedAt = DateTime.now();
  }
  bool approved = false, fail = false;

  /// Phase B M6: the server sends `allStaffReviewed` on each row (#538).
  bool serverFlag = false;
  bool? _flag(bool value) => serverFlag ? value : null;
  final calls = <String>[];
  final detailCalls = <String>[];
  DateTime get day =>
      DateTime(DateTime.now().year, DateTime.now().month, 4, 12);
  @override
  Future<({List<ReportSummary> rows, int total})> loadReports(
    String bucket, {
    int page = 1,
    int limit = 30,
    bool background = false,
  }) async {
    calls.add('$bucket:$page');
    if (fail && page == 2) {
      throw StateError('failed page');
    }
    if (bucket == 'current') {
      // A #538 server sends the flag on every row of BOTH buckets (one
      // toSummary for the whole list), so the current bucket's copy of
      // 'overlap' carries it too; it replaces the history copy in the union.
      return (
        rows: [
          summary('overlap', day, allReviewed: _flag(false)),
          summary(
            'future',
            DateTime(day.year, day.month + 1, 5),
            allReviewed: _flag(false),
          ),
        ],
        total: 2,
      );
    }
    return (
      rows: page == 1
          ? [
              summary(
                'review',
                day,
                review: !approved,
                allReviewed: _flag(approved),
              ),
              summary('overlap', day, allReviewed: _flag(false)),
            ]
          : [summary('reviewed', day, allReviewed: _flag(true))],
      total: 3,
    );
  }

  @override
  Future<ShiftReportDetail> loadReport(
    String id, {
    bool background = false,
  }) async {
    detailCalls.add(id);
    return ShiftReportDetail.fromJson({
        'shiftId': id,
        'roleName': 'Bartender',
        'venueName': 'The Riverside Hotel',
        'startsAt': day.toIso8601String(),
        'endsAt': day.add(const Duration(hours: 8)).toIso8601String(),
        'reportStatus': 'pending',
        'staff': [
          for (var i = 0; i < 2; i++)
            {
              'staffProfileId': '$id-$i',
              'staffName': 'Team member',
              'roleName': 'Bartender',
              'assignmentStatus': 'completed',
              'scheduledBreakMinutes': 0,
              'attendanceReviewed':
                  id == 'reviewed' || (id == 'review' && (approved || i == 0)),
            },
        ],
      });
  }

  /// A provider refresh with nothing changed on the server.
  void touch() {
    updatedAt = updatedAt!.add(const Duration(seconds: 1));
    notifyListeners();
  }

  void reviewAll() {
    approved = true;
    updatedAt = updatedAt!.add(const Duration(seconds: 1));
    notifyListeners();
  }
}

/// History rows the test sets, with the #538 flag on every row (so no report
/// detail is read). [reportRows] may change between reloads.
class MonthFixture extends HistoryFixture {
  MonthFixture(this.reportRows);
  List<ReportSummary> reportRows;
  @override
  Future<({List<ReportSummary> rows, int total})> loadReports(
    String bucket, {
    int page = 1,
    int limit = 30,
    bool background = false,
  }) async {
    calls.add('$bucket:$page');
    if (this.fail) throw StateError('failed load');
    final rows = bucket == 'history' ? reportRows : <ReportSummary>[];
    return (rows: rows, total: rows.length);
  }
}

void main() {
  setUpAll(() async {
    final fonts =
        '${File(Platform.resolvedExecutable).parent.parent.parent.path}/material_fonts';
    for (final entry in {
      'Roboto': 'roboto-regular.ttf',
      'MaterialIcons': 'materialicons-regular.otf',
    }.entries) {
      final loader = FontLoader(entry.key)
        ..addFont(
          File(
            '$fonts/${entry.value}',
          ).readAsBytes().then((bytes) => ByteData.sublistView(bytes)),
        );
      await loader.load();
    }
  });
  test(
    'complete loader reads all pages, unions overlapping buckets once',
    () async {
      final f = HistoryFixture();
      final rows = await loadCompleteHistory(
        (b, p) => f.loadReports(b, page: p),
      );
      expect(rows.map((r) => r.shiftId).toSet(), {
        'review',
        'overlap',
        'reviewed',
        'future',
      });
      expect(rows.length, 4);
      expect(f.calls, ['history:1', 'history:2', 'current:1']);
    },
  );
  test('complete loader fails closed on stalled pagination', () async {
    await expectLater(
      loadCompleteHistory(
        (b, p) async =>
            (rows: [summary('same', DateTime(2026, 11, 1))], total: 2),
      ),
      throwsStateError,
    );
  });
  test('calendar day range handles DST, cross-month and whole month', () {
    expect(
      HistoryPeriod.inclusiveDays(DateTime(2026, 3, 25), DateTime(2026, 4, 7)),
      14,
    );
    expect(
      HistoryPeriod.inclusiveDays(
        DateTime(2026, 10, 22),
        DateTime(2026, 11, 4),
      ),
      14,
    );
    expect(
      HistoryPeriod.inclusiveDays(
        DateTime(2026, 11, 1),
        DateTime(2026, 11, 15),
      ),
      15,
    );
    final month = HistoryPeriod.month(DateTime(2026, 11, 12));
    expect(month.contains(DateTime(2026, 11, 30, 23, 59)), isTrue);
    expect(month.contains(DateTime(2026, 12, 1)), isFalse);
    expect(month.end.day, 30);
  });
  Future<void> mount(
    WidgetTester t,
    HistoryFixture f, {
    Size size = const Size(393, 852),
    bool dark = false,
    double scale = 1,
    GlobalKey? capture,
  }) async {
    t.view.physicalSize = size;
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    await t.pumpWidget(
      ChangeNotifierProvider<VenueManagerProvider>.value(
        value: f,
        child: MaterialApp(
          theme: dark ? ThemeData.dark() : buildLightTheme(),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              disableAnimations: true,
              textScaler: TextScaler.linear(scale),
              padding: const EdgeInsets.only(top: 24, bottom: 24),
            ),
            child: child!,
          ),
          home: RepaintBoundary(
            key: capture,
            child: const VenueHistoryScreen(),
          ),
        ),
      ),
    );
    await t.pumpAndSettle();
  }

  testWidgets('period count uses all pages; review and approved use real flags', (
    t,
  ) async {
    final f = HistoryFixture();
    await mount(t, f);
    expect(find.text('3'), findsOneWidget);
    await t.tap(find.widgetWithText(TextButton, 'Need review'));
    await t.pumpAndSettle();
    expect(find.text('1'), findsOneWidget);
    expect(find.text('Bartender review'), findsOneWidget);
    expect(find.text('Bartender overlap'), findsNothing);
    await t.tap(find.widgetWithText(TextButton, 'Approved'));
    await t.pumpAndSettle();
    expect(find.text('1'), findsOneWidget);
    expect(find.text('Bartender reviewed'), findsOneWidget);
    // Review submission elsewhere refreshes the authoritative provider timestamp.
    f.reviewAll();
    // Provider refreshes are debounced into one quiet reload.
    await t.pump();
    await t.pump(const Duration(milliseconds: 700));
    await t.pumpAndSettle();
    expect(find.text('2'), findsOneWidget);
    expect(find.text('Bartender review'), findsOneWidget);
    await t.tap(find.widgetWithText(TextButton, 'Need review'));
    await t.pumpAndSettle();
    expect(find.text('Nothing to review'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
  testWidgets(
    'M6: with allStaffReviewed on each row, Need review and Approved need no report reads, also after a review',
    (t) async {
      final f = HistoryFixture()..serverFlag = true;
      await mount(t, f);
      expect(find.text('3'), findsOneWidget);
      await t.tap(find.widgetWithText(TextButton, 'Approved'));
      await t.pumpAndSettle();
      expect(find.text('1'), findsOneWidget);
      expect(find.text('Bartender reviewed'), findsOneWidget);
      expect(find.text('Bartender overlap'), findsNothing);
      f.reviewAll();
      await t.pump();
      await t.pump(const Duration(milliseconds: 700));
      await t.pumpAndSettle();
      expect(find.text('2'), findsOneWidget);
      expect(find.text('Bartender review'), findsOneWidget);
      // The old N+1 is gone: not one report detail was read.
      expect(f.detailCalls, isEmpty);
      expect(t.takeException(), isNull);
    },
  );
  test('M6: a row without allStaffReviewed (a server without #538) parses as null', () {
    final row = summary('old', DateTime(2026, 12, 4));
    expect(row.allStaffReviewed, isNull);
    expect(row.reviewsRemaining, isNull);
    final flagged = summary('new', DateTime(2026, 12, 4), allReviewed: false);
    expect(flagged.allStaffReviewed, isFalse);
    expect(flagged.reviewsRemaining, 1);
  });
  test('a list response without total ends paging instead of throwing', () async {
    stubSecureStorageChannel({'rab.accessToken': 'test'});
    addTearDown(clearSecureStorageChannel);
    final provider = VenueManagerProvider(
      ApiClient(
        httpClient: MockClient(
          (r) async => http.Response(
            r.url.path.endsWith('/venue-directory')
                ? '{"data":[{"id":"staff-0","firstName":"Alice","lastName":"Example","employmentStatus":"active"}]}'
                : '{"data":[]}',
            200,
          ),
        ),
      ),
      'fixture',
    );
    addTearDown(provider.dispose);
    final reports = await provider.loadReports('history');
    expect(reports.total, 0);
    final users = await provider.searchUsers('', 1);
    expect(users.total, 1);
  });
  testWidgets(
    'refreshes are debounced, keep the list on screen, and refetch only changed shifts',
    (t) async {
      final f = HistoryFixture();
      await mount(t, f);
      expect(f.detailCalls.toSet(), {'review', 'overlap', 'reviewed'});
      f.detailCalls.clear();
      final listCalls = f.calls.length;
      // A burst of provider refreshes with nothing changed.
      for (var i = 0; i < 3; i++) {
        f.touch();
        await t.pump(const Duration(milliseconds: 100));
      }
      // The list never blanks while it refreshes.
      expect(find.text('Bartender review'), findsOneWidget);
      await t.pump(const Duration(milliseconds: 700));
      expect(find.text('Bartender review'), findsOneWidget);
      await t.pumpAndSettle();
      // One reload (3 list pages), and no detail was fetched again.
      expect(f.calls.length - listCalls, 3);
      expect(f.detailCalls, isEmpty);
      // Only the shift whose summary changed is fetched again.
      f.reviewAll();
      await t.pump();
      await t.pump(const Duration(milliseconds: 700));
      await t.pumpAndSettle();
      expect(f.detailCalls, ['review']);
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'failed pagination hides totals and partial cards, retry recovers',
    (t) async {
      final f = HistoryFixture()..fail = true;
      await mount(t, f);
      expect(find.text('3'), findsNothing);
      expect(find.text('Bartender review'), findsNothing);
      expect(find.text('Retry'), findsOneWidget);
      f.fail = false;
      await t.tap(find.text('Retry'));
      await t.pumpAndSettle();
      expect(find.text('3'), findsOneWidget);
    },
  );
  for (final setup in [
    (const Size(360, 800), false, 1.0),
    (const Size(393, 852), true, 1.0),
    (const Size(320, 640), true, 2.0),
  ]) {
    testWidgets('layout $setup reduced motion and safe areas', (t) async {
      await mount(
        t,
        HistoryFixture(),
        size: setup.$1,
        dark: setup.$2,
        scale: setup.$3,
      );
      await t.drag(find.byType(ListView), const Offset(0, -400));
      await t.pumpAndSettle();
      expect(t.takeException(), isNull);
    });
  }
  testWidgets(
    'date picker discards cancel, caps inclusive ranges, accepts month',
    (t) async {
      HistoryPeriod? applied;
      await t.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () async {
                  applied = await pickHistoryPeriod(
                    context,
                    HistoryPeriod.month(DateTime(2026, 11)),
                  );
                },
                child: const Text('Dates'),
              ),
            ),
          ),
        ),
      );
      await t.tap(find.text('Dates'));
      await t.pumpAndSettle();
      await t.tap(find.text('Clear dates'));
      await t.pumpAndSettle();
      await t.tap(find.text('1').last);
      await t.tap(find.text('15').last);
      await t.pumpAndSettle();
      expect(
        find.text('Choose up to 14 days, including the start and end dates.'),
        findsOneWidget,
      );
      expect(
        t
            .widget<FilledButton>(
              find.widgetWithText(FilledButton, 'Apply dates'),
            )
            .onPressed,
        isNull,
      );
      await t.tap(find.text('14').last);
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('Apply dates'));
      await t.tap(find.text('Apply dates'));
      await t.pumpAndSettle();
      expect(HistoryPeriod.inclusiveDays(applied!.start, applied!.end), 14);
      applied = null;
      await t.tap(find.text('Dates'));
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('Cancel'));
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(applied, isNull);
      await t.tap(find.text('Dates'));
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('View month'));
      await t.tap(find.text('View month'));
      await t.pumpAndSettle();
      expect(applied!.wholeMonth, isTrue);
      expect(applied!.end.day, 30);
    },
  );
  testWidgets('cross-month range and compact picker remain accessible', (
    t,
  ) async {
    t.view.physicalSize = const Size(320, 640);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    await t.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(320, 640),
            textScaler: TextScaler.linear(2),
            disableAnimations: true,
          ),
          child: Scaffold(
            body: HistoryPeriodPicker(
              period: HistoryPeriod.month(DateTime(2026, 11)),
            ),
          ),
        ),
      ),
    );
    await t.ensureVisible(find.text('28').last);
    await t.tap(find.text('28').last);
    await t.pumpAndSettle();
    await t.ensureVisible(find.byTooltip('Next month'));
    await t.tap(find.byTooltip('Next month'));
    await t.pumpAndSettle();
    await t.ensureVisible(find.text('5').last);
    await t.tap(find.text('5').last);
    await t.pumpAndSettle();
    await t.ensureVisible(find.textContaining('8 days'));
    expect(find.textContaining('8 days'), findsOneWidget);
    expect(t.takeException(), isNull);
  });

  testWidgets('month/year choices and presets are pending until apply', (
    t,
  ) async {
    HistoryPeriod? result;
    await t.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () async {
                result = await pickHistoryPeriod(
                  context,
                  HistoryPeriod.month(DateTime(2026, 11)),
                );
              },
              child: const Text('Dates'),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('Dates'));
    await t.pumpAndSettle();
    await t.tap(find.text('2026'));
    await t.pumpAndSettle();
    await t.tap(find.text('2028'));
    await t.pumpAndSettle();
    await t.tap(find.text('November'));
    await t.pumpAndSettle();
    await t.tap(find.text('Feb'));
    await t.pumpAndSettle();
    expect(result, isNull);
    await t.ensureVisible(find.text('View month'));
    await t.tap(find.text('View month'));
    await t.pumpAndSettle();
    expect(result!.start, DateTime(2028, 2));
    expect(result!.end.day, 29);
    await t.tap(find.text('Dates'));
    await t.pumpAndSettle();
    await t.tap(find.text('Last 14 days'));
    await t.pumpAndSettle();
    expect(find.text('Apply dates'), findsOneWidget);
    await t.tap(find.text('This month'));
    await t.pumpAndSettle();
    expect(find.text('View month'), findsOneWidget);
    await t.tap(find.text('Clear dates'));
    await t.pumpAndSettle();
    expect(
      t
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'Apply dates'),
          )
          .onPressed,
      isNull,
    );
    await t.ensureVisible(find.text('Cancel'));
    await t.tap(find.text('Cancel'));
    await t.pumpAndSettle();
    expect(result, isNull);
  });
  testWidgets('capture history reference layout', (t) async {
    final boundary = GlobalKey();
    await mount(t, HistoryFixture(), capture: boundary);
    if (const bool.fromEnvironment('HISTORY_CAPTURE')) {
      await t.runAsync(() async {
        final image =
            await (boundary.currentContext!.findRenderObject()
                    as RenderRepaintBoundary)
                .toImage(pixelRatio: 2);
        final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
        await Directory('build/history-review').create(recursive: true);
        await File(
          'build/history-review/history.png',
        ).writeAsBytes(bytes!.buffer.asUint8List());
      });
    }
  });

  // Owner decision 2027-01-02 (History on the 1st, option b). The clock is
  // pinned in every test, so none depends on the day CI runs.
  group('History opens on last month when this month is empty', () {
    const note = 'No shifts yet in January. Showing December.';
    // The period button (the list's month headers repeat the month name).
    Finder periodButton(String label) =>
        find.widgetWithText(OutlinedButton, label);
    ReportSummary row(String id, DateTime at) =>
        summary(id, at, allReviewed: false);
    void pin(DateTime now) {
      venueHistoryClock = () => now;
      addTearDown(() => venueHistoryClock = DateTime.now);
    }

    Future<void> refresh(WidgetTester t, MonthFixture f) async {
      f.touch();
      await t.pump();
      await t.pump(const Duration(milliseconds: 700));
      await t.pumpAndSettle();
    }

    test('the rule: one month back, only when this month has no shift', () {
      final jan1 = DateTime(2027, 1, 1, 9);
      final dec = row('dec', DateTime(2026, 12, 20, 10));
      final jan = row('jan', DateTime(2027, 1, 14, 10));
      final nov = row('nov', DateTime(2026, 11, 20, 10));
      expect(previousMonthFallback([dec], jan1)!.label, 'December 2026');
      expect(previousMonthFallback([dec, jan], jan1), isNull);
      expect(previousMonthFallback([nov], jan1), isNull);
      expect(previousMonthFallback([], jan1), isNull);
      // A leap-year February and a mid-month day work the same way.
      expect(
        previousMonthFallback([
          row('feb', DateTime(2028, 2, 29, 10)),
        ], DateTime(2028, 3, 15))!.label,
        'February 2028',
      );
    });

    testWidgets('1 Jan, shifts only in December: December, with the line', (
      t,
    ) async {
      pin(DateTime(2027, 1, 1, 0, 1));
      final f = MonthFixture([
        row('dec-a', DateTime(2026, 12, 30, 18)),
        row('dec-b', DateTime(2026, 12, 9, 10)),
      ]);
      await mount(t, f);
      expect(periodButton('December 2026'), findsOneWidget);
      expect(find.text('January 2027'), findsNothing);
      expect(find.text(note), findsOneWidget);
      expect(find.text('2'), findsOneWidget);
      expect(find.text('Bartender dec-a'), findsOneWidget);
      expect(find.text('Bartender dec-b'), findsOneWidget);
      expect(find.text('No shifts in this period'), findsNothing);
      // Emptiness ignores the tab: Need review stays on December too.
      await t.tap(find.widgetWithText(TextButton, 'Need review'));
      await t.pumpAndSettle();
      expect(periodButton('December 2026'), findsOneWidget);
      expect(t.takeException(), isNull);
    });

    testWidgets('15 Jan, shifts in January: January as before, no line', (
      t,
    ) async {
      pin(DateTime(2027, 1, 15, 12));
      final f = MonthFixture([
        row('jan', DateTime(2027, 1, 14, 10)),
        row('dec', DateTime(2026, 12, 20, 10)),
      ]);
      await mount(t, f);
      expect(periodButton('January 2027'), findsOneWidget);
      expect(find.text(note), findsNothing);
      expect(find.byKey(const ValueKey('history-fallback-note')), findsNothing);
      expect(find.text('1'), findsOneWidget);
      expect(find.text('Bartender jan'), findsOneWidget);
      expect(find.text('Bartender dec'), findsNothing);
    });

    testWidgets('15 Jan, January still empty: December, with the line', (
      t,
    ) async {
      pin(DateTime(2027, 1, 15, 12));
      final f = MonthFixture([row('dec', DateTime(2026, 12, 20, 10))]);
      await mount(t, f);
      expect(periodButton('December 2026'), findsOneWidget);
      expect(find.text(note), findsOneWidget);
      expect(find.text('Bartender dec'), findsOneWidget);
    });

    for (final (label, rows) in [
      ('no shifts at all', <ReportSummary>[]),
      (
        'shifts only two months back (one month back only)',
        [row('nov', DateTime(2026, 11, 20, 10))],
      ),
    ]) {
      testWidgets('1 Jan, $label: January stays, with the empty text', (
        t,
      ) async {
        pin(DateTime(2027, 1, 1, 9));
        await mount(t, MonthFixture(rows));
        expect(periodButton('January 2027'), findsOneWidget);
        expect(find.text('No shifts in this period'), findsOneWidget);
        expect(
          find.text('Choose another period to see more history.'),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey('history-fallback-note')),
          findsNothing,
        );
        expect(find.text('Bartender nov'), findsNothing);
      });
    }

    testWidgets('a later refresh never moves the period: January stays when '
        'December shifts arrive', (t) async {
      pin(DateTime(2027, 1, 1, 9));
      final f = MonthFixture([]);
      await mount(t, f);
      expect(periodButton('January 2027'), findsOneWidget);
      f.reportRows = [row('dec', DateTime(2026, 12, 20, 10))];
      await refresh(t, f);
      expect(f.calls.where((c) => c == 'history:1').length, 2);
      expect(periodButton('January 2027'), findsOneWidget);
      expect(find.text('No shifts in this period'), findsOneWidget);
      expect(find.byKey(const ValueKey('history-fallback-note')), findsNothing);
    });

    testWidgets('fallen back, then a January shift arrives: December stays, '
        'the line goes (it is no longer true)', (t) async {
      pin(DateTime(2027, 1, 1, 9));
      final f = MonthFixture([row('dec', DateTime(2026, 12, 20, 10))]);
      await mount(t, f);
      expect(find.text(note), findsOneWidget);
      f.reportRows = [row('jan', DateTime(2027, 1, 1, 18)), ...f.reportRows];
      await refresh(t, f);
      expect(f.calls.where((c) => c == 'history:1').length, 2);
      expect(periodButton('December 2026'), findsOneWidget);
      expect(find.text('Bartender dec'), findsOneWidget);
      expect(find.text('Bartender jan'), findsNothing);
      expect(find.text(note), findsNothing);
    });

    testWidgets('the manager picks January after the fallback: January stays, '
        'also after a refresh', (t) async {
      pin(DateTime(2027, 1, 1, 9));
      final f = MonthFixture([row('dec', DateTime(2026, 12, 20, 10))]);
      await mount(t, f);
      expect(periodButton('December 2026'), findsOneWidget);
      await t.tap(periodButton('December 2026'));
      await t.pumpAndSettle();
      await t.tap(find.text('2026'));
      await t.pumpAndSettle();
      await t.tap(find.text('2027'));
      await t.pumpAndSettle();
      await t.tap(find.text('December'));
      await t.pumpAndSettle();
      await t.tap(find.text('Jan'));
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('View month'));
      await t.tap(find.text('View month'));
      await t.pumpAndSettle();
      expect(periodButton('January 2027'), findsOneWidget);
      expect(find.text('No shifts in this period'), findsOneWidget);
      expect(find.text(note), findsNothing);
      await refresh(t, f);
      expect(periodButton('January 2027'), findsOneWidget);
      expect(find.text('No shifts in this period'), findsOneWidget);
      expect(find.byKey(const ValueKey('history-fallback-note')), findsNothing);
    });

    testWidgets('a failed first load does not use up the check: Retry can '
        'still fall back', (t) async {
      pin(DateTime(2027, 1, 1, 9));
      final f = MonthFixture([row('dec', DateTime(2026, 12, 20, 10))])
        ..fail = true;
      await mount(t, f);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.text(note), findsNothing);
      f.fail = false;
      await t.tap(find.text('Retry'));
      await t.pumpAndSettle();
      expect(periodButton('December 2026'), findsOneWidget);
      expect(find.text(note), findsOneWidget);
      expect(find.text('Bartender dec'), findsOneWidget);
    });

    testWidgets('reopening History checks again', (t) async {
      pin(DateTime(2027, 1, 1, 9));
      final f = MonthFixture([]);
      await mount(t, f);
      expect(periodButton('January 2027'), findsOneWidget);
      f.reportRows = [row('dec', DateTime(2026, 12, 20, 10))];
      // A fresh open of the screen (new state), as when the tab is reopened.
      await t.pumpWidget(const SizedBox());
      await mount(t, f);
      expect(periodButton('December 2026'), findsOneWidget);
      expect(find.text(note), findsOneWidget);
    });
  });
}

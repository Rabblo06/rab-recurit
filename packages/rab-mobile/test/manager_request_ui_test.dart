import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/venue_manager/send_shift_backend_support.dart';
import 'package:rab_staff/features/venue_manager/send_shift_screen.dart';
import 'package:rab_staff/features/venue_manager/sent_shifts_screen.dart';
import 'package:rab_staff/features/venue_manager/venue_staff_directory.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';
import 'venue_manager_test.dart' show VenueFixture;
import 'support/biometric_test_support.dart';

void main() {
  final capture = GlobalKey();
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
          ).readAsBytes().then((b) => ByteData.sublistView(b)),
        );
      await loader.load();
    }
  });
  setUp(
    () => stubSecureStorageChannel({
      'rab.accessToken': 'test',
      'rab.refreshToken': 'test',
    }),
  );
  tearDown(clearSecureStorageChannel);
  Future<VenueManagerProvider> mount(
    WidgetTester tester,
    Widget page, {
    double width = 393,
    double scale = 1,
    bool dark = false,
    VenueFixture? source,
  }) async {
    tester.view.physicalSize = Size(width, 852);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final fixture = source ?? (VenueFixture()..sendAllowed = true);
    final provider = VenueManagerProvider(fixture.api, 'user-1');
    await tester.runAsync(() => provider.refresh());
    await tester.pumpWidget(
      ChangeNotifierProvider.value(
        value: provider,
        child: MaterialApp(
          theme: (dark ? buildDarkTheme() : buildLightTheme()).copyWith(
            platform: width == 393
                ? TargetPlatform.iOS
                : TargetPlatform.android,
          ),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: TextScaler.linear(scale),
              disableAnimations: true,
            ),
            child: child!,
          ),
          home: RepaintBoundary(key: capture, child: page),
        ),
      ),
    );
    await tester.pumpAndSettle();
    addTearDown(provider.dispose);
    return provider;
  }

  testWidgets('default role is staged and cancellation preserves selection', (
    tester,
  ) async {
    await mount(tester, const SendShiftScreen());
    await tester.tap(find.text('Select role').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Bartender'));
    await tester.pumpAndSettle();
    expect(find.text('Use Bartender'), findsOneWidget);
    Navigator.of(tester.element(find.text('Use Bartender'))).pop();
    await tester.pumpAndSettle();
    expect(find.text('Select role'), findsOneWidget);
    await tester.tap(find.text('Select role').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Bartender'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use Bartender'));
    await tester.pumpAndSettle();
    expect(find.text('Bartender'), findsOneWidget);
  });

  testWidgets('custom role creation persists and duplicate names are blocked', (
    tester,
  ) async {
    final source = VenueFixture()..sendAllowed = true;
    final provider = await mount(
      tester,
      const SendShiftScreen(partyAndRoles: true),
      source: source,
    );
    await tester.enterText(
      find.byKey(const ValueKey('send-party-name')),
      'Reception',
    );
    await tester.tap(find.text('Select role').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Add role'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, ' BARTENDER ');
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, 'Add role'));
    await tester.pumpAndSettle();
    expect(find.text('A role with this name already exists.'), findsOneWidget);
    expect(source.createdRoles, isEmpty);
    await tester.enterText(find.byType(TextField).last, '  Host  ');
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, 'Add role'));
    await tester.pumpAndSettle();
    expect(find.text('Use Host'), findsOneWidget);
    await tester.tap(find.text('Use Host'));
    await tester.pumpAndSettle();
    expect(find.text('Host'), findsOneWidget);
    expect(find.text('Reception'), findsOneWidget);
    await tester.runAsync(() => provider.refresh());
    expect(provider.jobRoles.any((r) => r['name'] == 'Host'), isTrue);
    expect(source.createdRoles.single['name'], 'Host');
  });

  testWidgets('time wheel cancellation keeps original canonical time', (
    tester,
  ) async {
    await mount(tester, const SendShiftScreen());
    await tester.tap(find.text('9:00 AM'));
    await tester.pumpAndSettle();
    expect(find.byType(CupertinoDatePicker), findsOneWidget);
    final picker = tester.widget<CupertinoDatePicker>(
      find.byType(CupertinoDatePicker),
    );
    picker.onDateTimeChanged(DateTime(2026, 1, 1, 20, 30));
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(find.text('9:00 AM'), findsOneWidget);
  });

  testWidgets('picker Confirm is disabled with no selection and has no Done', (
    tester,
  ) async {
    await mount(tester, const VenueSelectStaffScreen(initialSelection: {}));
    expect(find.text('Done'), findsNothing);
    expect(find.text('Confirm (0)'), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(
            find.byWidgetPredicate((w) => w is FilledButton),
          )
          .onPressed,
      isNull,
    );
  });

  testWidgets(
    'status sheet stages selection and clear search trims whitespace',
    (tester) async {
      final p = await mount(tester, const VenueSentShiftsScreen());
      await tester.tap(find.byTooltip('Filter shifts'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Confirmed').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<ChoiceChip>(find.byKey(const Key('sent-view-all')))
            .selected,
        isTrue,
      );
      await tester.enterText(find.byType(TextField), '  RIVERSIDE  ');
      await tester.pump();
      expect(
        find.byType(SentShiftCard),
        findsNWidgets(
          p.sentShifts
              .where((s) => s.venue.toLowerCase().contains('riverside'))
              .length,
        ),
      );
      await tester.tap(find.byTooltip('Clear search'));
      await tester.pump();
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        isEmpty,
      );
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets('a hard booking conflict cannot be selected', (tester) async {
    await mount(
      tester,
      VenueSelectStaffScreen(
        initialSelection: const {},
        startAt: DateTime(2026, 12, 8, 9),
        endAt: DateTime(2026, 12, 8, 17),
      ),
    );
    await tester.tap(find.text('Sam Example'));
    await tester.pumpAndSettle();
    expect(find.text('Confirm (0)'), findsOneWidget);
    await tester.tap(find.text('Alice Example'));
    await tester.pumpAndSettle();
    expect(find.text('Confirm (1)'), findsOneWidget);
  });

  test('party name / per-person roles / Add role are OFF by default', () {
    // Main's API does not accept these fields yet (forbidNonWhitelisted).
    expect(sendShiftPartyAndRolesEnabled, isFalse);
    expect(const SendShiftScreen().partyAndRoles, isFalse);
  });

  testWidgets(
    'flag OFF: no party name, per-person role or Add role; payload is the one main accepts',
    (tester) async {
      final source = VenueFixture()..sendAllowed = true;
      final staff = DirectoryUser.fromJson({
        'id': 'staff-0',
        'firstName': 'Alice',
        'lastName': '',
        'employmentStatus': 'active',
      });
      await mount(
        tester,
        SendShiftScreen(initialStaff: {'staff-0': staff}),
        source: source,
      );
      expect(find.byKey(const ValueKey('send-party-name')), findsNothing);
      // Only the shift-level role control: no per-person role button.
      expect(find.text('Select role'), findsOneWidget);
      await tester.tap(find.text('Select role').first);
      await tester.pumpAndSettle();
      expect(find.text('Add role'), findsNothing);
      await tester.tap(find.text('Bartender'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use Bartender'));
      await tester.pumpAndSettle();
      // No party name needed to send while the server cannot store one.
      await tester.tap(find.text('Send Shift Offer'));
      await tester.pumpAndSettle();
      expect(source.sentBody?['venueId'], 'venue-1');
      expect(source.sentBody?['jobRoleId'], 'role-1');
      expect(source.sentBody?['staffProfileIds'], ['staff-0']);
      expect(source.sentBody?.containsKey('partyName'), isFalse);
      final assignment =
          (source.sentBody?['staffAssignments'] as List).single as Map;
      expect(assignment.containsKey('jobRoleId'), isFalse);
      expect(assignment['staffProfileId'], 'staff-0');
      expect(source.createdRoles, isEmpty);
    },
  );

  group('Send Shift availability', () {
    DirectoryUser staff(String id, String first, {bool? available}) =>
        DirectoryUser.fromJson({
          'id': id,
          'firstName': first,
          'lastName': 'Example',
          'employmentStatus': 'active',
          'available': ?available,
        });
    Future<void> pickRoleAndSend(WidgetTester tester) async {
      await tester.tap(find.text('Select role').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Bartender'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use Bartender'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Send Shift Offer'));
      await tester.pumpAndSettle();
    }

    testWidgets('a hard booking conflict is blocked before sending', (
      tester,
    ) async {
      // staff-1 has a confirmed overlapping assignment in the window: the
      // directory reports it unavailable (the server would refuse it).
      final source = VenueFixture()..sendAllowed = true;
      await mount(
        tester,
        SendShiftScreen(initialStaff: {'staff-1': staff('staff-1', 'Sam')}),
        source: source,
      );
      await pickRoleAndSend(tester);
      expect(find.text('Staff not available'), findsOneWidget);
      expect(source.posted, isEmpty);
    });

    testWidgets(
      'a declared-day (soft) conflict is acknowledged and resent with acknowledgedAvailabilityConflicts',
      (tester) async {
        final source = VenueFixture()
          ..sendAllowed = true
          ..requestConflict = {
            'statusCode': 409,
            'code': 'STAFF_AVAILABILITY_CONFLICT',
            'message':
                'Alice Example has marked themselves as unavailable on Tuesday.',
            'totalRecipients': 1,
            'conflicts': [
              {
                'staffProfileId': 'staff-0',
                'staffName': 'Alice Example',
                'availableDays': ['Monday', 'Friday'],
                'conflictDates': [
                  {'date': '2026-12-08', 'weekday': 'Tuesday'},
                ],
              },
            ],
            'unknownAvailability': [],
          };
        await mount(
          tester,
          SendShiftScreen(initialStaff: {'staff-0': staff('staff-0', 'Alice')}),
          source: source,
        );
        await pickRoleAndSend(tester);
        // Not blocked client-side: the server's 409 asks for acknowledgement.
        expect(find.text('Staff not available'), findsNothing);
        expect(find.text('Check staff availability'), findsOneWidget);
        expect(source.posted, ['/shifts/request']);
        await tester.tap(find.text('Confirm anyway'));
        await tester.pumpAndSettle();
        expect(source.posted, ['/shifts/request', '/shifts/request']);
        final acks =
            source.sentBody!['acknowledgedAvailabilityConflicts'] as List;
        expect((acks.single as Map)['staffProfileId'], 'staff-0');
        expect(find.text('Shift submitted successfully'), findsOneWidget);
      },
    );

    testWidgets('an availability lookup that fails does not block sending', (
      tester,
    ) async {
      final source = VenueFixture()
        ..sendAllowed = true
        ..windowedDirectoryFails = true;
      // Availability unknown everywhere: the server decides.
      await mount(
        tester,
        SendShiftScreen(initialStaff: {'staff-1': staff('staff-1', 'Sam')}),
        source: source,
      );
      await pickRoleAndSend(tester);
      expect(find.text('Staff not available'), findsNothing);
      expect(source.posted, ['/shifts/request']);
      expect(source.sentBody!['staffProfileIds'], ['staff-1']);
    });
  });

  testWidgets(
    'flag ON: sending preserves supported request payload and checks availability',
    (tester) async {
      final source = VenueFixture()..sendAllowed = true;
      final staff = DirectoryUser.fromJson({
        'id': 'staff-0',
        'firstName': 'Alice',
        'lastName': '',
        'employmentStatus': 'active',
      });
      await mount(
        tester,
        SendShiftScreen(initialStaff: {'staff-0': staff}, partyAndRoles: true),
        source: source,
      );
      await tester.tap(find.text('Select role').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Bartender'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use Bartender'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('send-party-name')),
        '  Winter reception  ',
      );
      await tester.pump();
      await tester.tap(find.text('Send Shift Offer'));
      await tester.pumpAndSettle();
      expect(
        source.directoryQueries.any(
          (q) => q.containsKey('startAt') && q.containsKey('endAt'),
        ),
        isTrue,
      );
      expect(source.sentBody?['venueId'], 'venue-1');
      expect(source.sentBody?['staffProfileIds'], ['staff-0']);
      expect(source.sentBody?['partyName'], 'Winter reception');
      expect(
        (source.sentBody?['staffAssignments'] as List).single['jobRoleId'],
        'role-1',
      );
      expect(source.sentBody?.containsKey('breakMinutes'), isFalse);
    },
  );

  for (final width in [320.0, 393.0, 430.0]) {
    for (final scale in [1.0, 2.0]) {
      testWidgets('form fits $width at text $scale', (tester) async {
        // Flag ON is the fuller layout (party name + per-person roles).
        await mount(
          tester,
          const SendShiftScreen(partyAndRoles: true),
          width: width,
          scale: scale,
          dark: scale == 2,
        );
        expect(tester.takeException(), isNull);
        if (const bool.fromEnvironment('VM_VISUAL_CAPTURE')) {
          await tester.runAsync(() async {
            final image =
                await (capture.currentContext!.findRenderObject()
                        as RenderRepaintBoundary)
                    .toImage();
            final data = await image.toByteData(format: ui.ImageByteFormat.png);
            await Directory('.qa-screenshots/request').create(recursive: true);
            await File(
              '.qa-screenshots/request/form-$width-$scale.png',
            ).writeAsBytes(data!.buffer.asUint8List());
            image.dispose();
          });
        }
        await tester.drag(find.byType(ListView), const Offset(0, -400));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
      });
    }
  }
  for (final width in [360.0, 393.0]) {
    for (final dark in [false, true]) {
      testWidgets('populated form surfaces $width dark=$dark', (tester) async {
        final staff = DirectoryUser.fromJson({
          'id': 'staff-0',
          'firstName': 'Alice',
          'lastName': 'Example',
          'employmentStatus': 'active',
        });
        await mount(
          tester,
          SendShiftScreen(initialStaff: {'staff-0': staff}),
          width: width,
          dark: dark,
        );
        expect(tester.takeException(), isNull);
        final submit = find.ancestor(
          of: find.text('Send Shift Offer'),
          matching: find.byWidgetPredicate((widget) => widget is FilledButton),
        );
        expect(tester.widget<FilledButton>(submit).onPressed, isNull);
        for (final position in ['top', 'staff']) {
          if (position == 'staff') {
            await tester.drag(find.byType(ListView), const Offset(0, -450));
            await tester.pumpAndSettle();
          }
          expect(tester.takeException(), isNull);
          if (const bool.fromEnvironment('VM_VISUAL_CAPTURE')) {
            await tester.runAsync(() async {
              final image =
                  await (capture.currentContext!.findRenderObject()
                          as RenderRepaintBoundary)
                      .toImage();
              final data = await image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              await Directory(
                '.qa-screenshots/request-surfaces',
              ).create(recursive: true);
              await File(
                '.qa-screenshots/request-surfaces/$width-$dark-$position.png',
              ).writeAsBytes(data!.buffer.asUint8List());
              image.dispose();
            });
          }
        }
      });
    }
  }
}

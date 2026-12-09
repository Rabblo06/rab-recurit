import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/venue_manager/send_shift_screen.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_screens.dart';

import 'support/biometric_test_support.dart';
import 'venue_manager_test.dart' show VenueFixture;

/// Users/Profile interactions and responsive captures using scoped mock APIs.
///
/// Screenshots: `flutter test test/venue_users_flow_test.dart
/// --dart-define=VM_REDESIGN_CAPTURE_DIR=DIR` writes reference
/// screens as PNGs; normal runs write nothing.
const _captureDir = String.fromEnvironment('VM_REDESIGN_CAPTURE_DIR');

class _VisualBinding extends AutomatedTestWidgetsFlutterBinding {
  @override
  bool get disableShadows => false;
}

void main() {
  _VisualBinding();
  final boundary = GlobalKey();
  setUp(
    () => stubSecureStorageChannel({
      'rab.accessToken': 'test',
      'rab.refreshToken': 'test',
    }),
  );
  tearDown(clearSecureStorageChannel);
  setUpAll(() async {
    await (FontLoader(
      'CrewflowArial',
    )..addFont(rootBundle.load('assets/fonts/Arimo.ttf'))).load();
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

  Future<void> capture(WidgetTester tester, String name) async {
    expect(tester.takeException(), isNull);
    if (_captureDir.isEmpty) return;
    await tester.runAsync(() async {
      final image =
          await (boundary.currentContext!.findRenderObject()
                  as RenderRepaintBoundary)
              .toImage(pixelRatio: 2);
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      await Directory(_captureDir).create(recursive: true);
      await File(
        '$_captureDir/$name.png',
      ).writeAsBytes(bytes!.buffer.asUint8List());
      image.dispose();
    });
  }

  Future<VenueManagerProvider> mount(
    WidgetTester tester,
    VenueFixture f, {
    Widget Function(VenueManagerProvider p)? page,
    Size size = const Size(393, 852),
    double scale = 1,
    bool dark = false,
    bool reduced = false,
    TargetPlatform platform = TargetPlatform.android,
  }) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final auth = AuthProvider(
      apiClient: f.api,
      biometricAuthenticator: FakeBiometricAuthenticator(),
    );
    final p = VenueManagerProvider(f.api, 'user-1');
    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider.value(value: auth),
          ChangeNotifierProvider.value(value: p),
          ChangeNotifierProvider(create: (_) => NotificationsProvider(f.api)),
        ],
        child: MaterialApp(
          theme: (dark ? buildDarkTheme() : buildLightTheme()).copyWith(
            platform: platform,
            textTheme: (dark ? buildDarkTheme() : buildLightTheme()).textTheme
                .apply(fontFamily: 'Roboto'),
            primaryTextTheme: (dark ? buildDarkTheme() : buildLightTheme())
                .primaryTextTheme
                .apply(fontFamily: 'Roboto'),
          ),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: TextScaler.linear(scale),
              disableAnimations: reduced,
              padding: const EdgeInsets.only(top: 24, bottom: 24),
            ),
            child: RepaintBoundary(key: boundary, child: child),
          ),
          home: const VenueManagerShell(),
        ),
      ),
    );
    await tester.pumpAndSettle();
    if (page != null) {
      Navigator.of(
        tester.element(find.byType(VenueManagerHome)),
      ).push(MaterialPageRoute<void>(builder: (_) => page(p)));
      await tester.pumpAndSettle();
    }
    addTearDown(() {
      auth.dispose();
      p.dispose();
    });
    return p;
  }

  Finder row(int n) => find.byKey(ValueKey('vm-users-row-staff-$n'));
  testWidgets(
    'hold lifts compact row; release keeps menu; tap and scroll differ',
    (tester) async {
      final f = VenueFixture()..sendAllowed = true;
      await mount(tester, f, page: (_) => const VenueUsersScreen());
      final gesture = await tester.startGesture(tester.getCenter(row(0)));
      await tester.pump(const Duration(milliseconds: 449));
      expect(find.byKey(const ValueKey('vm-quick-actions')), findsNothing);
      await tester.pump(const Duration(milliseconds: 2));
      await gesture.up();
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('vm-quick-actions')), findsOneWidget);
      expect(find.text('WORK PROFILE'), findsNothing);
      expect(find.byType(VenueStaffProfileScreen), findsNothing);
      await capture(tester, 'users-menu');
      await tester.tapAt(const Offset(5, 600));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('vm-quick-actions')), findsNothing);
      final drag = await tester.startGesture(tester.getCenter(row(0)));
      await drag.moveBy(const Offset(0, -20));
      await tester.pump(const Duration(milliseconds: 600));
      await drag.up();
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('vm-quick-actions')), findsNothing);
      await tester.tap(row(0));
      await tester.pumpAndSettle();
      expect(find.byType(VenueStaffProfileScreen), findsOneWidget);
    },
  );
  testWidgets(
    'profile menu saves both tags; directory filters reflect changes',
    (tester) async {
      final f = VenueFixture()..sendAllowed = true;
      await mount(tester, f, page: (_) => const VenueUsersScreen());
      await tester.tap(row(0));
      await tester.pumpAndSettle();
      expect(find.text('Staff reviews'), findsOneWidget);
      expect(find.text('4.6'), findsNothing);
      expect(find.text('Full time'), findsOneWidget);
      await capture(tester, 'staff-profile');
      await tester.tap(find.byKey(const ValueKey('vm-staff-profile-more')));
      await tester.pumpAndSettle();
      await capture(tester, 'profile-menu');
      await tester.tap(find.text('Add to favourite'));
      await tester.pumpAndSettle();
      expect(f.favourites, contains('staff-0'));
      await tester.tap(find.byKey(const ValueKey('vm-staff-profile-more')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Add to emergency'));
      await tester.pumpAndSettle();
      expect(f.emergencies, contains('staff-0'));
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('vm-users-chip-emergency')));
      await tester.pumpAndSettle();
      expect(row(0), findsOneWidget);
      expect(row(1), findsNothing);
      expect(f.posted, isEmpty);
    },
  );
  testWidgets(
    'edit selection survives search and filters; opening draft never submits',
    (tester) async {
      final f = VenueFixture()
        ..sendAllowed = true
        ..favourites.add('staff-1');
      await mount(tester, f, page: (_) => const VenueUsersScreen());
      await tester.tap(find.text('Edit'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<FilledButton>(
              find.byKey(const ValueKey('vm-users-send-offer')),
            )
            .onPressed,
        isNull,
      );
      await tester.longPress(row(0));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('vm-quick-actions')), findsNothing);
      await tester.enterText(
        find.byKey(const ValueKey('vm-users-search')),
        '  SAM  ',
      );
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pumpAndSettle();
      expect(f.directoryQueries.last['q'], 'SAM');
      await tester.tap(row(1));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('vm-users-chip-favourite')));
      await tester.pumpAndSettle();
      expect(find.text('2 selected'), findsOneWidget);
      expect(find.text('Done'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('vm-users-send-offer')));
      await tester.pumpAndSettle();
      expect(find.byType(SendShiftScreen), findsOneWidget);
      expect(f.posted, isEmpty);
    },
  );
  testWidgets('picker has no Done; hard conflict cannot select; unknown can', (
    tester,
  ) async {
    final f = VenueFixture()..sendAllowed = true;
    await mount(
      tester,
      f,
      page: (_) => VenueSelectStaffScreen(
        initialSelection: const {},
        startAt: DateTime(2026, 12, 5, 9),
        endAt: DateTime(2026, 12, 5, 17),
      ),
    );
    expect(find.text('Done'), findsNothing);
    await tester.tap(row(1));
    await tester.pumpAndSettle();
    expect(find.text('0 selected'), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(
            find.byKey(const ValueKey('vm-users-send-offer')),
          )
          .onPressed,
      isNull,
    );
    await tester.tap(row(0));
    await tester.pumpAndSettle();
    expect(find.text('Confirm (1)'), findsOneWidget);
  });
  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    for (final dark in [false, true]) {
      for (final scale in [1.0, 2.0]) {
        testWidgets('Users/Profile ${platform.name} dark=$dark scale=$scale', (
          tester,
        ) async {
          final f = VenueFixture()..sendAllowed = true;
          await mount(
            tester,
            f,
            size: Size(scale == 2 ? 320 : 393, 852),
            platform: platform,
            dark: dark,
            scale: scale,
            reduced: true,
            page: (_) => const VenueUsersScreen(),
          );
          expect(tester.takeException(), isNull);
          await capture(tester, '${platform.name}-$dark-$scale-users');
          await tester.tap(row(0));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          await capture(tester, '${platform.name}-$dark-$scale-profile');
          await tester.drag(find.byType(ListView).last, const Offset(0, -650));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          expect(
            find
                .byKey(const ValueKey('vm-staff-profile-primary'))
                .hitTestable(),
            findsOneWidget,
          );
          await capture(tester, '${platform.name}-$dark-$scale-profile-bottom');
        });
      }
    }
  }
  testWidgets('lower-row menu stays in safe area and Escape dismisses it', (
    tester,
  ) async {
    final f = VenueFixture()
      ..sendAllowed = true
      ..staffCount = 5;
    await mount(
      tester,
      f,
      size: const Size(360, 640),
      page: (_) => const VenueUsersScreen(),
    );
    await tester.scrollUntilVisible(
      row(4),
      80,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.longPress(row(4));
    await tester.pumpAndSettle();
    final bounds = tester.getRect(
      find.byKey(const ValueKey('vm-quick-actions')),
    );
    expect(bounds.top, greaterThanOrEqualTo(24));
    expect(bounds.bottom, lessThanOrEqualTo(616));
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('vm-quick-actions')), findsNothing);
    expect(tester.takeException(), isNull);
  });
  testWidgets(
    'picker rechecks individual overnight window without losing selection',
    (tester) async {
      final f = VenueFixture()..sendAllowed = true;
      final start = DateTime.utc(2026, 12, 5, 23),
          end = DateTime.utc(2026, 12, 6, 4);
      await mount(
        tester,
        f,
        page: (_) => VenueSelectStaffScreen(
          initialSelection: {'staff-0': DirectoryUser.fromJson(f.profile(0))},
          startAt: DateTime.utc(2026, 12, 5, 9),
          endAt: DateTime.utc(2026, 12, 5, 17),
          staffWindows: {'staff-0': (start: start, end: end)},
        ),
      );
      expect(
        f.directoryQueries.any(
          (q) =>
              q['startAt'] == start.toIso8601String() &&
              q['endAt'] == end.toIso8601String(),
        ),
        isTrue,
      );
      expect(find.text('Confirm (1)'), findsOneWidget);
      expect(f.posted, isEmpty);
    },
  );
  testWidgets(
    'missing profile values remain honest; Send Offer preselects correct staff',
    (tester) async {
      final f = VenueFixture()..sendAllowed = true;
      await mount(tester, f, page: (_) => const VenueUsersScreen());
      await tester.tap(row(2));
      await tester.pumpAndSettle();
      expect(find.text('Not provided'), findsWidgets);
      expect(
        find.textContaining('Review summary is not available'),
        findsOneWidget,
      );
      expect(find.text('4.6'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('vm-staff-profile-primary')));
      await tester.pumpAndSettle();
      final screen = tester.widget<SendShiftScreen>(
        find.byType(SendShiftScreen),
      );
      expect(screen.initialStaff.keys, ['staff-2']);
      expect(f.posted, isEmpty);
    },
  );
}

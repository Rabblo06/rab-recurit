import 'dart:ui' as ui;
import 'package:flutter/rendering.dart';
import 'package:rab_staff/features/welcome/onboarding_motion.dart';
import 'dart:io';
import 'package:flutter/services.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/core/auth/biometric_authenticator.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/auth_flow/auth_flow_shell.dart';

import 'support/biometric_test_support.dart';

/// What remains of the Welcome-flow suite after the owner's December CF
/// opening removed the Welcome step from `AuthFlowShell`: the returning
/// sign-in form is visible and usable, and the (now standalone) Get Started
/// control stays still on press.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUpAll(() async {
    final fonts =
        '${File(Platform.resolvedExecutable).parent.parent.parent.path}/material_fonts';
    for (final entry in {
      'Roboto': 'roboto-regular.ttf',
      'MaterialIcons': 'materialicons-regular.otf',
    }.entries) {
      await (FontLoader(entry.key)..addFont(
            File(
              '$fonts/${entry.value}',
            ).readAsBytes().then(ByteData.sublistView),
          ))
          .load();
    }
  });

  late Map<String, String> secureStore;
  setUp(() => secureStore = {});
  tearDown(clearSecureStorageChannel);

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 80; i++) {
      await tester.pump(const Duration(milliseconds: 16));
    }
  }

  AuthProvider freshAuth() => AuthProvider(
    apiClient: ApiClient(),
    biometricAuthenticator: FakeBiometricAuthenticator(
      capability: BiometricCapability.unavailable,
    ),
  );

  for (final delayedFrame in [false, true]) {
    testWidgets(
      'returning login is visible and usable after ${delayedFrame ? "a delayed frame" : "normal frames"}',
      (tester) async {
        tester.view.physicalSize = const Size(393, 851);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);
        secureStore['rab.onboarding.hasSeenWelcome'] = 'true';
        stubSecureStorageChannel(secureStore);
        final auth = freshAuth();
        addTearDown(auth.dispose);
        await waitUntilPhaseNot(auth, AuthPhase.loading);
        await tester.pumpWidget(
          ChangeNotifierProvider.value(
            value: auth,
            child: MaterialApp(
              theme: buildLightTheme(),
              home: const AuthFlowShell(),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 100));
        if (delayedFrame) {
          // Simulate a busy emulator: the sheet's next frame is its final
          // frame, with no intermediate threshold-crossing frame.
          await tester.pump(const Duration(seconds: 1));
        }
        await settle(tester);

        for (final content in [
          find.text('Welcome back'),
          find.byType(TextField).first,
          find.byType(TextField).last,
          find.text('Sign In'),
        ]) {
          final opacities = tester.widgetList<Opacity>(
            find.ancestor(of: content, matching: find.byType(Opacity)),
          );
          expect(opacities, isNotEmpty);
          expect(opacities.every((widget) => widget.opacity == 1), isTrue);
          expect(content.hitTestable(), findsOneWidget);
        }
        await tester.enterText(
          find.byType(TextField).first,
          'preview@example.test',
        );
        await tester.enterText(find.byType(TextField).last, 'PreviewOnly');
        await tester.pump();
        expect(
          tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
          isNotNull,
        );
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }

  testWidgets(
    'Get Started pixels stay still on press and callback has no delay',
    (tester) async {
      var calls = 0;
      final key = GlobalKey();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Center(
              child: RepaintBoundary(
                key: key,
                child: OnboardingCta(onPressed: () => calls++),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      Future<List<int>> pixels() async => (await tester.runAsync(() async {
        final image =
            await (key.currentContext!.findRenderObject()
                    as RenderRepaintBoundary)
                .toImage();
        final data = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
        image.dispose();
        return data!.buffer.asUint8List().toList();
      }))!;
      final before = await pixels();
      final gesture = await tester.startGesture(
        tester.getCenter(find.text('Get Started')),
      );
      await tester.pump(const Duration(milliseconds: 200));
      expect(await pixels(), before);
      expect(calls, 0);
      await gesture.up();
      expect(calls, 1);
      await tester.pump(const Duration(milliseconds: 200));
      expect(await pixels(), before);
    },
  );

  // The Welcome -> Login hand-off tests (morph, swipe-to-complete, Back,
  // Get Started in place, hasSeenWelcome persistence, matched composition,
  // 75 ms motion samples) were removed with the owner's December CF opening:
  // AuthFlowShell now opens straight on the sign-in form and no longer shows
  // Welcome / Get Started at all (see cf_opening_visual_test.dart and
  // widget_test.dart for the replacement coverage).
}

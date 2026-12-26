import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/app.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/features/welcome/premium_splash.dart';
import 'support/biometric_test_support.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUpAll(() async {
    await (FontLoader(
      'CrewflowArial',
    )..addFont(rootBundle.load('assets/fonts/Arimo.ttf'))).load();
    await (FontLoader(
      'MaterialIcons',
    )..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'))).load();
  });
  tearDown(clearSecureStorageChannel);
  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    for (final size in [
      const Size(360, 800),
      const Size(393, 852),
      const Size(430, 932),
    ]) {
      testWidgets('CF opening layout ${platform.name} ${size.width}', (
        t,
      ) async {
        debugDefaultTargetPlatformOverride = platform;
        addTearDown(() => debugDefaultTargetPlatformOverride = null);
        t.view.devicePixelRatio = 1;
        t.view.physicalSize = size;
        t.view.padding = FakeViewPadding(
          top: platform == TargetPlatform.iOS ? 47 : 24,
          bottom: platform == TargetPlatform.iOS ? 34 : 24,
        );
        addTearDown(t.view.reset);
        stubSecureStorageChannel({});
        final auth = AuthProvider(
          apiClient: ApiClient(
            httpClient: MockClient((_) async => http.Response('{}', 401)),
          ),
          biometricAuthenticator: FakeBiometricAuthenticator(),
        );
        await auth.initialized;
        final boundary = GlobalKey();
        await t.pumpWidget(
          ChangeNotifierProvider(
            create: (_) => auth,
            child: RepaintBoundary(key: boundary, child: const RabApp()),
          ),
        );
        await t.pump();
        const output = String.fromEnvironment('CF_CAPTURE_DIR');
        final record =
            output.isNotEmpty &&
            platform == TargetPlatform.android &&
            size.width == 393;
        for (var frame = 0; frame <= 72; frame++) {
          if (frame > 0) await t.pump(const Duration(milliseconds: 50));
          expect(t.takeException(), isNull);
          final marks = find.byWidgetPredicate(
            (w) => w is CustomPaint && w.painter is LivingCfPainter,
          );
          expect(
            marks,
            findsOneWidget,
            reason: 'Only one visible CF at frame $frame',
          );
          if (output.isNotEmpty &&
              (record || frame == 22 || frame == 42 || frame == 56)) {
            await t.runAsync(() async {
              final image =
                  await (boundary.currentContext!.findRenderObject()
                          as RenderRepaintBoundary)
                      .toImage();
              final bytes = await image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              final file = File(
                record
                    ? '$output/frame-${frame.toString().padLeft(3, '0')}.png'
                    : '$output/${platform.name}-${size.width.toInt()}-$frame.png',
              );
              await file.parent.create(recursive: true);
              await file.writeAsBytes(bytes!.buffer.asUint8List());
              image.dispose();
            });
          }
        }
        expect(
          find.byKey(const ValueKey('premium-splash-overlay')),
          findsNothing,
        );
        expect(find.text('Sign In'), findsOneWidget);
        expect(find.text('Get started'), findsNothing);
        await t.pumpWidget(const SizedBox.shrink());
        debugDefaultTargetPlatformOverride = null;
      });
    }
  }
}

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/app.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'package:rab_staff/core/auth/biometric_authenticator.dart';
import 'package:rab_staff/features/security/security_platform.dart';
import 'package:rab_staff/navigation/app_shell.dart';

import 'support/account_security_test_support.dart';
import 'support/biometric_test_support.dart';

/// Security review of #501, M1: the login → home curtain snapshots the last
/// painted frame and draws it for ~700 ms after the sign-in. After setup at
/// sign-in that frame must never be the recovery codes (the secure window is
/// already gone by then, so a recorder or cast would see them).
///
/// Deliberately WITHOUT Reduce Motion: the curtain only runs with animations
/// on. Fixed-duration pumps only (the login mark loops, so nothing settles).
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, String> secureStore;
  setUp(() => secureStore = {});
  tearDown(clearSecureStorageChannel);

  Future<void> frames(WidgetTester tester, [int count = 80]) async {
    for (var i = 0; i < count; i++) {
      await tester.pump(const Duration(milliseconds: 16));
    }
  }

  http.Response json(Object body, int status) => http.Response(
    jsonEncode(body),
    status,
    headers: {'content-type': 'application/json'},
  );

  const codes = ['AAAA-BBBB-CCCC-DDDD', 'EEEE-FFFF-GGGG-HHHH'];

  testWidgets(
    'M1: after the codes, the frame the curtain snapshots holds no codes and no secure screen',
    (tester) async {
      stubSecureStorageChannel(secureStore);
      installFakeSecurityPlatform();
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) {
          return json({
            'code': 'SECOND_FACTOR_REQUIRED',
            'requirement': 'enroll',
            'challengeToken': 'mfc_enrol',
          }, 409);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          return json({
            'otpauthUri':
                'otpauth://totp/Crewflow:boss%40example.test?secret=JBSWY3DPEHPK3PXP',
            'manualKey': 'JBSW Y3DP EHPK 3PXP',
          }, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
          return json({
            'accessToken': 'access-1',
            'refreshToken': 'refresh-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          }, 200);
        }
        if (path.endsWith('/auth/me')) return json(fakeUserJson(), 200);
        if (path.endsWith('/offers/mine')) return json([], 200);
        if (path.endsWith('/notifications/unread-count')) {
          return json({'count': 0}, 200);
        }
        if (path.endsWith('/notifications')) return json([], 200);
        if (path.endsWith('/attendance/me/active')) {
          return json({'attendance': null}, 200);
        }
        if (path.endsWith('/attendance/me/history')) return json([], 200);
        return http.Response('not found', 404);
      });
      final auth = AuthProvider(
        apiClient: ApiClient(httpClient: client),
        biometricAuthenticator: FakeBiometricAuthenticator(
          capability: BiometricCapability.unavailable,
        ),
      );

      Future<void> tapText(String text) async {
        final target = find.text(text);
        await tester.ensureVisible(target);
        await frames(tester, 20);
        await tester.tap(target);
        await frames(tester);
      }

      await tester.pumpWidget(
        ChangeNotifierProvider.value(value: auth, child: const RabApp()),
      );
      await frames(tester, 400); // the opening, with motion
      await tester.enterText(find.byType(TextField).at(0), 'boss@example.test');
      await tester.enterText(find.byType(TextField).at(1), 'password123');
      await frames(tester);
      await tester.tap(find.text('Sign In'));
      await frames(tester, 120);

      await tapText('Set up now');
      await tester.enterText(find.byType(TextField).first, '654321');
      await frames(tester);
      await tapText('Confirm code');
      expect(find.text('Save your recovery codes'), findsOneWidget);
      expect(SecureWindow.isActive, isTrue);
      await tapText('I’ve saved these codes somewhere safe.');

      // The instant the app unlocks is when the curtain takes its snapshot
      // (the next build). The tree painted then must hold no code and no
      // secure screen.
      final atUnlock = <({bool codesOnScreen, bool secure})>[];
      void onChange() {
        if (auth.canAccessAuthenticatedUi && atUnlock.isEmpty) {
          atUnlock.add((
            codesOnScreen: find.textContaining('AAAA').evaluate().isNotEmpty,
            secure: SecureWindow.isActive,
          ));
        }
      }

      auth.addListener(onChange);
      addTearDown(() => auth.removeListener(onChange));

      final next = find.text('Continue');
      await tester.ensureVisible(next);
      await frames(tester, 20);
      await tester.tap(next);

      var sawCurtain = false;
      for (var i = 0; i < 300; i++) {
        await tester.pump(const Duration(milliseconds: 16));
        if (find
            .byKey(const ValueKey('login-home-curtain'))
            .evaluate()
            .isNotEmpty) {
          sawCurtain = true;
          expect(SecureWindow.isActive, isFalse);
          expect(find.textContaining('AAAA'), findsNothing);
        }
      }

      expect(atUnlock, hasLength(1));
      expect(atUnlock.single.codesOnScreen, isFalse);
      expect(atUnlock.single.secure, isFalse);
      expect(sawCurtain, isTrue, reason: 'the curtain ran (animations on)');
      expect(find.byType(AppShell), findsOneWidget);
      expect(secureStore['rab.accessToken'], 'access-1');
    },
  );

  // Re-review N2: the guard itself. A plain staff sign-in (no second factor)
  // with a SecureWindow mounted over the login screen: the curtain must draw
  // the white fallback, never a RawImage snapshot. The control case, without
  // the window, does draw the snapshot (so the assertion can fail).
  for (final secure in [true, false]) {
    testWidgets(
      secure
          ? 'N2: with a SecureWindow mounted, the curtain never draws a snapshot (RawImage)'
          : 'N2 control: without a SecureWindow, the curtain draws the login snapshot',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        SecureWindow.resetForTest();
        final client = MockClient((request) async {
          final path = request.url.path;
          if (path.endsWith('/auth/login')) {
            return json({
              'accessToken': 'access-1',
              'refreshToken': 'refresh-1',
              'mustResetPassword': false,
            }, 200);
          }
          if (path.endsWith('/auth/me')) return json(fakeUserJson(), 200);
          if (path.endsWith('/offers/mine')) return json([], 200);
          if (path.endsWith('/notifications/unread-count')) {
            return json({'count': 0}, 200);
          }
          if (path.endsWith('/notifications')) return json([], 200);
          if (path.endsWith('/attendance/me/active')) {
            return json({'attendance': null}, 200);
          }
          if (path.endsWith('/attendance/me/history')) return json([], 200);
          return http.Response('not found', 404);
        });
        final auth = AuthProvider(
          apiClient: ApiClient(httpClient: client),
          biometricAuthenticator: FakeBiometricAuthenticator(
            capability: BiometricCapability.unavailable,
          ),
        );

        await tester.pumpWidget(
          ChangeNotifierProvider.value(
            value: auth,
            child: Directionality(
              textDirection: TextDirection.ltr,
              child: Stack(
                children: [
                  const RabApp(),
                  if (secure) const SecureWindow(child: SizedBox.shrink()),
                ],
              ),
            ),
          ),
        );
        await frames(tester, 400); // the opening, with motion
        expect(SecureWindow.isActive, secure);

        await auth.login('alice@example.test', 'password123');

        var curtainFrames = 0;
        var snapshotFrames = 0;
        for (var i = 0; i < 300; i++) {
          await tester.pump(const Duration(milliseconds: 16));
          if (find
              .byKey(const ValueKey('login-home-curtain'))
              .evaluate()
              .isNotEmpty) {
            curtainFrames++;
            if (find.byType(RawImage).evaluate().isNotEmpty) snapshotFrames++;
          }
        }

        expect(curtainFrames, greaterThan(0), reason: 'the curtain ran');
        if (secure) {
          expect(snapshotFrames, 0);
        } else {
          expect(snapshotFrames, greaterThan(0));
        }
        expect(find.byType(AppShell), findsOneWidget);
      },
    );
  }
}

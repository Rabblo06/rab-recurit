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
import 'package:rab_staff/features/login/second_factor_screen.dart';
import 'package:rab_staff/navigation/app_shell.dart';

import 'support/account_security_test_support.dart';
import 'support/biometric_test_support.dart';
import 'support/reduced_motion.dart';

/// Owner decision 2026-12-26 (Twenty parity; Twenty's PROVISION_REQUIRED at
/// sign-in): when the server answers `409 SECOND_FACTOR_REQUIRED
/// {requirement: 'enroll'}`, the app sets two-factor up right there and
/// stores NOTHING until the recovery codes are saved. Also tw-be contract
/// §7.4b: an issued recovery code that turned two-factor off is never silent.
/// The network is mocked here only; production code calls the real routes.
void main() {
  reduceMotionForEachTest();
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, String> secureStore;
  setUp(() => secureStore = {});
  tearDown(clearSecureStorageChannel);

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 80; i++) {
      await tester.pump(const Duration(milliseconds: 16));
    }
  }

  http.Response json(Object body, int status) => http.Response(
    jsonEncode(body),
    status,
    headers: {'content-type': 'application/json'},
  );

  http.Response? appRoutes(String path) {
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
    return null;
  }

  Future<void> tapText(WidgetTester tester, String text) async {
    final target = find.text(text);
    await tester.ensureVisible(target);
    await settle(tester);
    await tester.tap(target);
    await settle(tester);
  }

  Future<void> reachPasswordForm(WidgetTester tester, AuthProvider auth) async {
    await tester.pumpWidget(
      ChangeNotifierProvider.value(value: auth, child: const RabApp()),
    );
    await settle(tester);
    await tester.enterText(find.byType(TextField).at(0), 'boss@example.test');
    await tester.enterText(find.byType(TextField).at(1), 'password123');
    await settle(tester);
    await tester.tap(find.text('Sign In'));
    await settle(tester);
  }

  AuthProvider providerWith(MockClient client) => AuthProvider(
    apiClient: ApiClient(httpClient: client),
    biometricAuthenticator: FakeBiometricAuthenticator(
      capability: BiometricCapability.unavailable,
    ),
  );

  final enrolChallenge = {
    'code': 'SECOND_FACTOR_REQUIRED',
    'requirement': 'enroll',
    'challengeToken': 'mfc_enrol',
    'challengeExpiresAt': '2026-12-26T12:05:00.000Z',
  };
  const material = {
    'otpauthUri':
        'otpauth://totp/Crewflow:boss%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Crewflow',
    'manualKey': 'JBSW Y3DP EHPK 3PXP',
  };
  const codes = [
    'AAAA-BBBB-CCCC-DDDD',
    'EEEE-FFFF-GGGG-HHHH',
    'JJJJ-KKKK-MMMM-NNNN',
  ];

  bool stored() =>
      secureStore.containsKey('rab.accessToken') ||
      secureStore.containsKey('rab.refreshToken');

  testWidgets(
    'enroll: setup at sign-in — intro, connect, a wrong first code keeps the step, codes held until saved, then signed in',
    (tester) async {
      stubSecureStorageChannel(secureStore);
      final platform = installFakeSecurityPlatform();
      final calls = <String, List<Map<String, dynamic>>>{};
      final platforms = <String?>[];
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.contains('/auth/mfa/challenge/')) {
          calls
              .putIfAbsent(path.split('/auth/mfa/challenge/').last, () => [])
              .add(jsonDecode(request.body) as Map<String, dynamic>);
          platforms.add(
            request.headers['X-Client-Platform'] ??
                request.headers['x-client-platform'],
          );
        }
        if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          return json(material, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          if (body['code'] != '654321') {
            return json({
              'code': 'MFA_CODE_INVALID',
              'message': 'That code didn’t work.',
              'attemptsRemaining': 4,
            }, 401);
          }
          return json({
            'accessToken': 'access-1',
            'refreshToken': 'refresh-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          }, 200);
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      final auth = providerWith(client);
      await reachPasswordForm(tester, auth);

      // Intro: the server asked for setup; nothing exists yet.
      expect(find.text('Set up two-factor authentication'), findsOneWidget);
      expect(find.text('Verify your sign-in'), findsNothing);
      expect(find.textContaining('turned off'), findsNothing);
      expect(auth.secondFactorRequirement, 'enroll');
      expect(auth.isAuthenticated, isFalse);
      expect(stored(), isFalse);

      await tapText(tester, 'Set up now');
      expect(calls['enrolment'], [
        {'challengeToken': 'mfc_enrol'},
      ]);
      expect(find.text('Connect your authenticator'), findsOneWidget);
      expect(find.text('Account · boss@example.test'), findsOneWidget);
      expect(
        platform.secure,
        isTrue,
        reason: 'FLAG_SECURE while the key is shown',
      );

      await tapText(tester, 'Open authenticator app');
      expect(platform.opened.single.scheme, 'otpauth');

      await tester.enterText(find.byType(TextField).first, '111111');
      await settle(tester);
      await tapText(tester, 'Confirm code');
      expect(find.textContaining('That code didn’t work'), findsOneWidget);
      expect(find.textContaining('4 tries left'), findsOneWidget);
      expect(find.text('Connect your authenticator'), findsOneWidget);
      expect(stored(), isFalse);

      await tester.enterText(find.byType(TextField).first, '654321');
      await settle(tester);
      await tapText(tester, 'Confirm code');
      expect(calls['enrolment/confirm']!.last, {
        'challengeToken': 'mfc_enrol',
        'code': '654321',
      });

      // Codes: shown once; the session waits in memory, the app stays here.
      expect(find.text('Save your recovery codes'), findsOneWidget);
      for (final code in codes) {
        expect(find.textContaining(code.substring(0, 4)), findsWidgets);
      }
      expect(auth.secondFactorSessionHeld, isTrue);
      expect(auth.isAuthenticated, isFalse);
      expect(stored(), isFalse);
      expect(find.byType(AppShell), findsNothing);
      expect(platform.secure, isTrue);

      // Continue is held until the codes are acknowledged; Back is held too.
      await tapText(tester, 'Continue');
      expect(find.text('Save your recovery codes'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('security-back')));
      await settle(tester);
      expect(
        find.textContaining('tick the box before you leave'),
        findsOneWidget,
      );
      expect(stored(), isFalse);

      await tapText(tester, 'I’ve saved these codes somewhere safe.');
      await tapText(tester, 'Continue');

      expect(find.byType(AppShell), findsOneWidget);
      expect(auth.isAuthenticated, isTrue);
      expect(auth.secondFactorSessionHeld, isFalse);
      expect(secureStore['rab.accessToken'], 'access-1');
      expect(platforms.every((p) => p == 'mobile'), isTrue);
      expect(calls.containsKey('cancel'), isFalse);
    },
  );

  testWidgets(
    'enroll: "Back to sign in" on the intro abandons the challenge server-side and stores nothing',
    (tester) async {
      stubSecureStorageChannel(secureStore);
      installFakeSecurityPlatform();
      final cancelled = <Map<String, dynamic>>[];
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
        if (path.endsWith('/auth/mfa/challenge/cancel')) {
          cancelled.add(jsonDecode(request.body) as Map<String, dynamic>);
          return http.Response('', 204);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          fail('nothing is started before "Set up now"');
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      final auth = providerWith(client);
      await reachPasswordForm(tester, auth);

      await tapText(tester, 'Back to sign in');
      expect(cancelled, [
        {'challengeToken': 'mfc_enrol'},
      ]);
      expect(find.text('Sign In'), findsOneWidget);
      expect(auth.secondFactorPending, isFalse);
      expect(stored(), isFalse);
    },
  );

  for (final ending in [
    (
      name: 'expired',
      status: 401,
      code: 'MFA_CHALLENGE_EXPIRED',
      message: 'Your sign-in expired. Please sign in again.',
      expected: 'Your verification session has expired',
    ),
    (
      name: 'wrong step',
      status: 403,
      code: 'MFA_WRONG_STEP',
      message: 'This sign-in needs your existing authenticator code.',
      expected: 'This sign-in needs your existing authenticator code.',
    ),
  ]) {
    testWidgets(
      'enroll: the challenge ends during setup (${ending.name}) → "Let’s start again", nothing stored',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final client = MockClient((request) async {
          final path = request.url.path;
          if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
          if (path.endsWith('/auth/mfa/challenge/enrolment')) {
            return json(material, 200);
          }
          if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
            return json({
              'code': ending.code,
              'message': ending.message,
            }, ending.status);
          }
          return appRoutes(path) ?? http.Response('not found', 404);
        });
        final auth = providerWith(client);
        await reachPasswordForm(tester, auth);
        await tapText(tester, 'Set up now');
        await tester.enterText(find.byType(TextField).first, '654321');
        await settle(tester);
        await tapText(tester, 'Confirm code');

        expect(find.text('Let’s start again'), findsOneWidget);
        expect(find.textContaining(ending.expected), findsOneWidget);
        expect(auth.secondFactorPending, isFalse);
        expect(auth.secondFactorSessionHeld, isFalse);
        expect(stored(), isFalse);
        await tapText(tester, 'Back to sign in');
        expect(find.text('Sign In'), findsOneWidget);
      },
    );
  }

  testWidgets(
    'enroll: already set up elsewhere (MFA_ALREADY_ENABLED) ends with the server’s words',
    (tester) async {
      stubSecureStorageChannel(secureStore);
      installFakeSecurityPlatform();
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          return json({
            'code': 'MFA_ALREADY_ENABLED',
            'message':
                'Two-factor authentication is already set up. Please sign in again.',
          }, 409);
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      final auth = providerWith(client);
      await reachPasswordForm(tester, auth);
      await tapText(tester, 'Set up now');

      expect(find.text('Let’s start again'), findsOneWidget);
      expect(
        find.textContaining('already set up. Please sign in again.'),
        findsOneWidget,
      );
      expect(auth.secondFactorPending, isFalse);
      expect(stored(), isFalse);
    },
  );

  test(
    'closed mid-setup: a held session never outlives a cancel or a new sign-in, and is never stored',
    () async {
      stubSecureStorageChannel(secureStore);
      var logins = 0;
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) {
          logins++;
          return json(enrolChallenge, 409);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
          return json({
            'accessToken': 'access-1',
            'refreshToken': 'refresh-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          }, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/cancel')) {
          return http.Response('', 204);
        }
        return http.Response('not found', 404);
      });
      final auth = providerWith(client);

      await expectLater(
        auth.login('boss@example.test', 'password123'),
        throwsA(isA<SecondFactorRequired>()),
      );
      expect(await auth.confirmSecondFactorEnrolment('654321'), codes);
      expect(auth.secondFactorSessionHeld, isTrue);
      await auth.cancelSecondFactor();
      expect(auth.secondFactorSessionHeld, isFalse);
      await expectLater(auth.finishHeldSignIn(), throwsA(isA<ApiException>()));

      await expectLater(
        auth.login('boss@example.test', 'password123'),
        throwsA(isA<SecondFactorRequired>()),
      );
      await auth.confirmSecondFactorEnrolment('654321');
      await expectLater(
        auth.login('boss@example.test', 'password123'),
        throwsA(isA<SecondFactorRequired>()),
      );
      expect(
        auth.secondFactorSessionHeld,
        isFalse,
        reason: 'a new sign-in drops it',
      );
      expect(logins, 3);
      expect(stored(), isFalse);
      expect(auth.isAuthenticated, isFalse);
    },
  );

  group('tw-be contract §7.4b: an issued recovery code turned two-factor off', () {
    Future<void> useRecoveryCode(WidgetTester tester) async {
      await tapText(tester, 'Use a recovery code');
      await tester.enterText(
        find.byKey(const ValueKey('recovery-code')),
        'ISSU-EDCO-DE00-0001',
      );
      await settle(tester);
      await tapText(tester, 'Verify recovery code');
    }

    http.Response verifyChallenge() => json({
      'code': 'SECOND_FACTOR_REQUIRED',
      'requirement': 'verify',
      'challengeToken': 'mfc_verify',
    }, 409);

    testWidgets(
      '200 with twoFactorTurnedOff: says so before the sign-in finishes; Continue signs in',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final client = MockClient((request) async {
          final path = request.url.path;
          if (path.endsWith('/auth/login')) return verifyChallenge();
          if (path.endsWith('/auth/mfa/challenge/verify')) {
            return json({
              'accessToken': 'access-2',
              'refreshToken': 'refresh-2',
              'mustResetPassword': false,
              'twoFactorTurnedOff': true,
            }, 200);
          }
          return appRoutes(path) ?? http.Response('not found', 404);
        });
        final auth = providerWith(client);
        await reachPasswordForm(tester, auth);
        await useRecoveryCode(tester);

        expect(find.text('Two-factor authentication is off'), findsOneWidget);
        expect(find.text(kTwoFactorTurnedOffLine), findsOneWidget);
        expect(auth.isAuthenticated, isFalse);
        expect(stored(), isFalse);
        expect(find.byType(AppShell), findsNothing);

        await tapText(tester, 'Continue');
        expect(find.byType(AppShell), findsOneWidget);
        expect(secureStore['rab.accessToken'], 'access-2');
        expect(auth.twoFactorTurnedOff, isFalse);
      },
    );

    testWidgets('200 without the field: signs in straight away, no notice', (
      tester,
    ) async {
      stubSecureStorageChannel(secureStore);
      installFakeSecurityPlatform();
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) return verifyChallenge();
        if (path.endsWith('/auth/mfa/challenge/verify')) {
          return json({
            'accessToken': 'access-3',
            'refreshToken': 'refresh-3',
            'mustResetPassword': false,
          }, 200);
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      final auth = providerWith(client);
      await reachPasswordForm(tester, auth);
      await useRecoveryCode(tester);

      expect(find.text('Two-factor authentication is off'), findsNothing);
      expect(find.byType(AppShell), findsOneWidget);
    });

    for (final flagged in [true, false]) {
      testWidgets(
        '409 enroll after the code (twoFactorTurnedOff: $flagged): setup on the NEW challenge, the line only when the server says so',
        (tester) async {
          stubSecureStorageChannel(secureStore);
          installFakeSecurityPlatform();
          final enrolments = <Map<String, dynamic>>[];
          final client = MockClient((request) async {
            final path = request.url.path;
            if (path.endsWith('/auth/login')) return verifyChallenge();
            if (path.endsWith('/auth/mfa/challenge/verify')) {
              return json({
                'code': 'SECOND_FACTOR_REQUIRED',
                'requirement': 'enroll',
                'challengeToken': 'mfc_fresh',
                if (flagged) 'twoFactorTurnedOff': true,
              }, 409);
            }
            if (path.endsWith('/auth/mfa/challenge/enrolment')) {
              enrolments.add(jsonDecode(request.body) as Map<String, dynamic>);
              return json(material, 200);
            }
            return appRoutes(path) ?? http.Response('not found', 404);
          });
          final auth = providerWith(client);
          await reachPasswordForm(tester, auth);
          await useRecoveryCode(tester);

          expect(find.text('Set up two-factor authentication'), findsOneWidget);
          expect(
            find.text(kTwoFactorTurnedOffSetupNowLine),
            flagged ? findsOneWidget : findsNothing,
          );
          expect(stored(), isFalse);
          await tapText(tester, 'Set up now');
          expect(enrolments, [
            {'challengeToken': 'mfc_fresh'},
          ]);
        },
      );
    }
  });
}

import 'dart:async';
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

  group('security review of #501 (M1, L1–L5)', () {
    /// One backend for the review cases. `confirm` / `verify` answer those
    /// routes; every `/auth/logout` is recorded with its bearer and body.
    ({
      MockClient client,
      List<({String? bearer, Map<String, dynamic> body})> logouts,
    })
    backend({
      Object login = const {},
      Future<http.Response> Function(Map<String, dynamic> body)? confirm,
      Future<http.Response> Function(Map<String, dynamic> body)? verify,
    }) {
      final logouts = <({String? bearer, Map<String, dynamic> body})>[];
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) {
          return json(
            login is Map && login.isNotEmpty ? login : enrolChallenge,
            409,
          );
        }
        if (path.endsWith('/auth/logout')) {
          logouts.add((
            bearer:
                request.headers['Authorization'] ??
                request.headers['authorization'],
            body: jsonDecode(request.body) as Map<String, dynamic>,
          ));
          return http.Response('', 204);
        }
        if (path.endsWith('/auth/mfa/challenge/cancel')) {
          return http.Response('', 204);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          return json(material, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm') &&
            confirm != null) {
          return confirm(jsonDecode(request.body) as Map<String, dynamic>);
        }
        if (path.endsWith('/auth/mfa/challenge/verify') && verify != null) {
          return verify(jsonDecode(request.body) as Map<String, dynamic>);
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      return (client: client, logouts: logouts);
    }

    final verifyChallenge = {
      'code': 'SECOND_FACTOR_REQUIRED',
      'requirement': 'verify',
      'challengeToken': 'mfc_verify',
    };
    Map<String, dynamic> session(
      String n, {
      Object? codes,
      bool turnedOff = false,
    }) => {
      'accessToken': 'access-$n',
      'refreshToken': 'refresh-$n',
      'mustResetPassword': false,
      'recoveryCodes': ?codes,
      if (turnedOff) 'twoFactorTurnedOff': true,
    };

    Future<void> flush() =>
        Future<void>.delayed(const Duration(milliseconds: 10));

    test(
      'L1: a confirm answer that lands after a cancel is never held or stored, and its session is revoked',
      () async {
        stubSecureStorageChannel(secureStore);
        final pending = Completer<http.Response>();
        final b = backend(confirm: (_) => pending.future);
        final auth = providerWith(b.client);
        await expectLater(
          auth.login('boss@example.test', 'pw'),
          throwsA(isA<SecondFactorRequired>()),
        );

        final inFlight = auth.confirmSecondFactorEnrolment('654321');
        await flush();
        await auth.cancelSecondFactor();
        pending.complete(json(session('1', codes: codes), 200));
        await expectLater(inFlight, throwsA(isA<ApiException>()));
        await flush();

        expect(auth.secondFactorSessionHeld, isFalse);
        expect(auth.isAuthenticated, isFalse);
        expect(stored(), isFalse);
        expect(b.logouts.map((l) => l.body['refreshToken']), ['refresh-1']);
        expect(b.logouts.single.bearer, 'Bearer access-1');
      },
    );

    for (final turnedOff in [false, true]) {
      test(
        'L1: a verify 200 (twoFactorTurnedOff: $turnedOff) that lands after a cancel signs nothing in, holds nothing, revokes it',
        () async {
          stubSecureStorageChannel(secureStore);
          final pending = Completer<http.Response>();
          final b = backend(
            login: verifyChallenge,
            verify: (_) => pending.future,
          );
          final auth = providerWith(b.client);
          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );

          final inFlight = auth.verifySecondFactor('654321');
          await flush();
          await auth.cancelSecondFactor();
          pending.complete(json(session('2', turnedOff: turnedOff), 200));
          await inFlight;
          await flush();

          expect(auth.secondFactorSessionHeld, isFalse);
          expect(auth.twoFactorTurnedOff, isFalse);
          expect(auth.isAuthenticated, isFalse);
          expect(stored(), isFalse);
          expect(b.logouts.map((l) => l.body['refreshToken']), ['refresh-2']);
        },
      );
    }

    test(
      'L2: logout() during a held session revokes it once with its own tokens and stores nothing',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          confirm: (_) async => json(session('1', codes: codes), 200),
        );
        final auth = providerWith(b.client);
        await expectLater(
          auth.login('boss@example.test', 'pw'),
          throwsA(isA<SecondFactorRequired>()),
        );
        await auth.confirmSecondFactorEnrolment('654321');
        expect(auth.secondFactorSessionHeld, isTrue);

        await auth.logout();
        await flush();

        expect(auth.secondFactorSessionHeld, isFalse);
        expect(b.logouts.length, 1);
        expect(b.logouts.single.body, {'refreshToken': 'refresh-1'});
        expect(b.logouts.single.bearer, 'Bearer access-1');
        expect(stored(), isFalse);
      },
    );

    test(
      'L2: if loading the account fails after the codes, the held session is revoked',
      () async {
        stubSecureStorageChannel(secureStore);
        final logouts = <String?>[];
        final client = MockClient((request) async {
          final path = request.url.path;
          if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
          if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
            return json(session('1', codes: codes), 200);
          }
          if (path.endsWith('/auth/me')) return json({'message': 'down'}, 503);
          if (path.endsWith('/auth/logout')) {
            logouts.add(
              (jsonDecode(request.body) as Map)['refreshToken'] as String?,
            );
            return http.Response('', 204);
          }
          return http.Response('not found', 404);
        });
        final auth = providerWith(client);
        await expectLater(
          auth.login('boss@example.test', 'pw'),
          throwsA(isA<SecondFactorRequired>()),
        );
        await auth.confirmSecondFactorEnrolment('654321');
        await expectLater(auth.finishHeldSignIn(), throwsA(anything));
        await flush();
        expect(logouts, contains('refresh-1'));
        expect(auth.isAuthenticated, isFalse);
        expect(stored(), isFalse);
      },
    );

    for (final bad in [
      (
        name: 'no access token',
        body: {'refreshToken': 'refresh-1', 'recoveryCodes': codes},
      ),
      (name: 'empty recovery codes', body: session('1', codes: <String>[])),
      (
        name: 'a code that is not a string',
        body: session('1', codes: ['AAAA-BBBB-CCCC-DDDD', 7]),
      ),
      (
        name: 'an empty code',
        body: session('1', codes: ['AAAA-BBBB-CCCC-DDDD', '']),
      ),
    ]) {
      testWidgets(
        'L5: a confirm 200 with ${bad.name} fails closed ("Let’s start again"), nothing held or stored',
        (tester) async {
          stubSecureStorageChannel(secureStore);
          installFakeSecurityPlatform();
          final b = backend(confirm: (_) async => json(bad.body, 200));
          final auth = providerWith(b.client);
          await reachPasswordForm(tester, auth);
          await tapText(tester, 'Set up now');
          await tester.enterText(find.byType(TextField).first, '654321');
          await settle(tester);
          await tapText(tester, 'Confirm code');

          expect(find.text('Let’s start again'), findsOneWidget);
          expect(
            find.textContaining('We couldn’t finish signing you in'),
            findsOneWidget,
          );
          expect(find.text('Save your recovery codes'), findsNothing);
          expect(auth.secondFactorSessionHeld, isFalse);
          expect(stored(), isFalse);
          if (bad.body['accessToken'] != null) {
            expect(
              b.logouts.map((l) => l.body['refreshToken']),
              ['refresh-1'],
              reason: 'a session that came with a bad answer is revoked',
            );
          }
        },
      );
    }

    Future<void> useRecoveryCode(WidgetTester tester) async {
      await tapText(tester, 'Use a recovery code');
      await tester.enterText(
        find.byKey(const ValueKey('recovery-code')),
        'ISSU-EDCO-DE00-0009',
      );
      await settle(tester);
      await tapText(tester, 'Verify recovery code');
    }

    for (final bad in [
      (
        name: 'a turned-off 200 without a token',
        status: 200,
        body: <String, dynamic>{
          'refreshToken': 'refresh-3',
          'twoFactorTurnedOff': true,
        },
      ),
      (
        name: 'a 409 that is not enroll',
        status: 409,
        body: <String, dynamic>{
          'code': 'SECOND_FACTOR_REQUIRED',
          'requirement': 'verify',
          'challengeToken': 'mfc_again',
        },
      ),
      (
        name: 'a 409 enroll without a token',
        status: 409,
        body: <String, dynamic>{
          'code': 'SECOND_FACTOR_REQUIRED',
          'requirement': 'enroll',
        },
      ),
    ]) {
      testWidgets(
        'L5: ${bad.name} after the recovery code fails closed, nothing held or stored',
        (tester) async {
          stubSecureStorageChannel(secureStore);
          installFakeSecurityPlatform();
          final b = backend(
            login: verifyChallenge,
            verify: (_) async => json(bad.body, bad.status),
          );
          final auth = providerWith(b.client);
          await reachPasswordForm(tester, auth);
          await useRecoveryCode(tester);

          expect(find.text('Let’s start again'), findsOneWidget);
          expect(find.text('Set up two-factor authentication'), findsNothing);
          expect(find.text('Two-factor authentication is off'), findsNothing);
          expect(auth.secondFactorPending, isFalse);
          expect(auth.secondFactorSessionHeld, isFalse);
          expect(stored(), isFalse);
        },
      );
    }

    testWidgets(
      'L3: rab://login on the recovery codes screen is ignored; the codes stay and Continue still signs in',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final b = backend(
          confirm: (_) async => json(session('1', codes: codes), 200),
        );
        final auth = providerWith(b.client);
        await reachPasswordForm(tester, auth);
        await tapText(tester, 'Set up now');
        await tester.enterText(find.byType(TextField).first, '654321');
        await settle(tester);
        await tapText(tester, 'Confirm code');
        expect(find.text('Save your recovery codes'), findsOneWidget);

        tester
            .state<NavigatorState>(find.byType(Navigator).first)
            .pushNamed('rab://login');
        await settle(tester);
        await settle(tester);

        expect(find.text('Save your recovery codes'), findsOneWidget);
        expect(auth.secondFactorSessionHeld, isTrue);
        expect(b.logouts, isEmpty);
        await tapText(tester, 'I’ve saved these codes somewhere safe.');
        await tapText(tester, 'Continue');
        expect(find.byType(AppShell), findsOneWidget);
        expect(secureStore['rab.accessToken'], 'access-1');
      },
    );

    testWidgets(
      'L4: Back on "two-factor is off" never signs in: it returns to sign-in, stores nothing and revokes the held session',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final b = backend(
          login: verifyChallenge,
          verify: (_) async => json(session('4', turnedOff: true), 200),
        );
        final auth = providerWith(b.client);
        await reachPasswordForm(tester, auth);
        await useRecoveryCode(tester);
        expect(find.text('Two-factor authentication is off'), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('security-back')));
        await settle(tester);

        expect(find.text('Sign In'), findsOneWidget);
        expect(find.byType(AppShell), findsNothing);
        expect(auth.isAuthenticated, isFalse);
        expect(auth.secondFactorSessionHeld, isFalse);
        expect(stored(), isFalse);
        expect(b.logouts.map((l) => l.body['refreshToken']), ['refresh-4']);
      },
    );
  });

  group('security review of #501 @829bc20ff (L-A, I-1, I-2)', () {
    /// `/auth/me` waits on [me] once; every request's path and bearer is kept.
    ({MockClient client, List<({String path, String? bearer})> log}) backend({
      required Map<String, dynamic> loginChallenge,
      Completer<void>? me,
      Map<String, dynamic>? confirmed,
      Map<String, dynamic>? verified,
    }) {
      final log = <({String path, String? bearer})>[];
      var meHeld = false;
      final client = MockClient((request) async {
        final path = request.url.path;
        log.add((
          path: path,
          bearer:
              request.headers['Authorization'] ??
              request.headers['authorization'],
        ));
        if (path.endsWith('/auth/login')) return json(loginChallenge, 409);
        if (path.endsWith('/auth/logout')) return http.Response('', 204);
        if (path.endsWith('/auth/mfa/challenge/cancel')) {
          return http.Response('', 204);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment')) {
          return json(material, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
          return json(confirmed ?? const {}, confirmed == null ? 404 : 200);
        }
        if (path.endsWith('/auth/mfa/challenge/verify')) {
          return json(verified ?? const {}, verified == null ? 404 : 200);
        }
        if (path.endsWith('/auth/me') && me != null && !meHeld) {
          meHeld = true;
          await me.future;
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      return (client: client, log: log);
    }

    final verifyChallenge = {
      'code': 'SECOND_FACTOR_REQUIRED',
      'requirement': 'verify',
      'challengeToken': 'mfc_verify',
    };
    Map<String, dynamic> session(String n, {Object? codes}) => {
      'accessToken': 'access-$n',
      'refreshToken': 'refresh-$n',
      'mustResetPassword': false,
      'recoveryCodes': ?codes,
    };
    bool isLogout(({String path, String? bearer}) r) =>
        r.path.endsWith('/auth/logout');

    Future<void> pushLoginLink(WidgetTester tester) async {
      tester
          .state<NavigatorState>(find.byType(Navigator).first)
          .pushNamed('rab://login');
      await settle(tester);
      await settle(tester);
    }

    testWidgets(
      'L-A: rab://login while Continue waits for /auth/me is ignored; the sign-in finishes, no /auth/logout, tokens stored',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final me = Completer<void>();
        final b = backend(
          loginChallenge: enrolChallenge,
          me: me,
          confirmed: session('A', codes: codes),
        );
        final auth = providerWith(b.client);
        await reachPasswordForm(tester, auth);
        await tapText(tester, 'Set up now');
        await tester.enterText(find.byType(TextField).first, '654321');
        await settle(tester);
        await tapText(tester, 'Confirm code');
        await tapText(tester, 'I’ve saved these codes somewhere safe.');
        await tapText(tester, 'Continue');
        expect(auth.signInFinishing, isTrue, reason: '/auth/me is held');
        expect(auth.secondFactorSessionHeld, isFalse);

        await pushLoginLink(tester);
        me.complete();
        await settle(tester);

        expect(b.log.where(isLogout), isEmpty);
        expect(auth.isAuthenticated, isTrue);
        expect(auth.signInFinishing, isFalse);
        expect(secureStore['rab.accessToken'], 'access-A');
        expect(secureStore['rab.refreshToken'], 'refresh-A');
        expect(find.byType(AppShell), findsOneWidget);
      },
    );

    testWidgets(
      'L-A: rab://login while a direct verify 200 waits for /auth/me is ignored; signed in, no /auth/logout, tokens stored',
      (tester) async {
        stubSecureStorageChannel(secureStore);
        installFakeSecurityPlatform();
        final me = Completer<void>();
        final b = backend(
          loginChallenge: verifyChallenge,
          me: me,
          verified: session('B'),
        );
        final auth = providerWith(b.client);
        await reachPasswordForm(tester, auth);
        await tapText(tester, 'Use a recovery code');
        await tester.enterText(
          find.byKey(const ValueKey('recovery-code')),
          'AAAA-BBBB-CCCC-DDDD',
        );
        await settle(tester);
        await tapText(tester, 'Verify recovery code');
        expect(auth.signInFinishing, isTrue, reason: '/auth/me is held');
        expect(auth.secondFactorPending, isFalse);

        await pushLoginLink(tester);
        me.complete();
        await settle(tester);

        expect(b.log.where(isLogout), isEmpty);
        expect(auth.isAuthenticated, isTrue);
        expect(secureStore['rab.accessToken'], 'access-B');
        expect(secureStore['rab.refreshToken'], 'refresh-B');
        expect(find.byType(AppShell), findsOneWidget);
      },
    );

    test(
      'I-1: with a stored session, every /auth/mfa/challenge/* request (enrolment, confirm, verify, cancel) carries no Authorization',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          loginChallenge: enrolChallenge,
          confirmed: session('C', codes: codes),
          verified: session('D'),
        );
        final auth = providerWith(b.client);
        await auth.initialized;
        await auth.api.storeTokens('access-old', 'refresh-old');

        await expectLater(
          auth.login('boss@example.test', 'password123'),
          throwsA(isA<SecondFactorRequired>()),
        );
        await auth.startSecondFactorEnrolment();
        await auth.confirmSecondFactorEnrolment('654321');
        // A fresh challenge, abandoned with Back: /cancel.
        await expectLater(
          auth.login('boss@example.test', 'password123'),
          throwsA(isA<SecondFactorRequired>()),
        );
        await auth.cancelSecondFactor();
        expect(secureStore['rab.accessToken'], 'access-old');

        // A verify challenge too, sent while the old pair is still stored.
        final v = backend(
          loginChallenge: verifyChallenge,
          verified: session('D'),
        );
        final auth2 = providerWith(v.client);
        await auth2.initialized;
        await auth2.api.storeTokens('access-old', 'refresh-old');
        await expectLater(
          auth2.login('boss@example.test', 'password123'),
          throwsA(isA<SecondFactorRequired>()),
        );
        await auth2.verifySecondFactor('123456');

        final challenge = [
          ...b.log,
          ...v.log,
        ].where((r) => r.path.contains('/auth/mfa/challenge/'));
        expect(
          challenge
              .map((r) => r.path.split('/auth/mfa/challenge/').last)
              .toSet(),
          containsAll(['enrolment', 'enrolment/confirm', 'cancel', 'verify']),
        );
        for (final r in challenge) {
          expect(r.bearer, isNull, reason: r.path);
        }
      },
    );

    test(
      'I-2: with an enroll challenge pending, verifySecondFactor throws and sends no /verify',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          loginChallenge: enrolChallenge,
          verified: session('E'),
        );
        final auth = providerWith(b.client);
        await auth.initialized;
        await expectLater(
          auth.login('boss@example.test', 'password123'),
          throwsA(isA<SecondFactorRequired>()),
        );
        expect(auth.secondFactorRequirement, 'enroll');

        await expectLater(
          auth.verifySecondFactor('123456'),
          throwsA(
            isA<ApiException>().having((e) => e.statusCode, 'status', 401),
          ),
        );
        expect(
          b.log.where((r) => r.path.endsWith('/auth/mfa/challenge/verify')),
          isEmpty,
        );
        expect(auth.secondFactorPending, isTrue, reason: 'setup can go on');
      },
    );
  });

  group('re-review of #501 (N1, N3): revoking a session that was never stored', () {
    /// `logout` answers each `/auth/logout` in turn (the last one repeats);
    /// every logout and refresh is recorded with its bearer and body.
    ({
      MockClient client,
      List<({String? bearer, Map<String, dynamic> body})> logouts,
      List<Map<String, dynamic>> refreshes,
    })
    backend({
      required Map<String, dynamic> confirmBody,
      List<int> logoutStatuses = const [204],
      http.Response Function()? refresh,
    }) {
      final logouts = <({String? bearer, Map<String, dynamic> body})>[];
      final refreshes = <Map<String, dynamic>>[];
      final client = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/auth/login')) return json(enrolChallenge, 409);
        if (path.endsWith('/auth/mfa/challenge/enrolment/confirm')) {
          return json(confirmBody, 200);
        }
        if (path.endsWith('/auth/mfa/challenge/cancel')) {
          return http.Response('', 204);
        }
        if (path.endsWith('/auth/logout')) {
          logouts.add((
            bearer:
                request.headers['Authorization'] ??
                request.headers['authorization'],
            body: jsonDecode(request.body) as Map<String, dynamic>,
          ));
          final status =
              logoutStatuses[(logouts.length - 1).clamp(
                0,
                logoutStatuses.length - 1,
              )];
          return status == 204
              ? http.Response('', 204)
              : json({'statusCode': status}, status);
        }
        if (path.endsWith('/auth/refresh')) {
          refreshes.add(jsonDecode(request.body) as Map<String, dynamic>);
          return refresh?.call() ?? json({'statusCode': 401}, 401);
        }
        return appRoutes(path) ?? http.Response('not found', 404);
      });
      return (client: client, logouts: logouts, refreshes: refreshes);
    }

    Future<void> flush() =>
        Future<void>.delayed(const Duration(milliseconds: 20));

    Future<AuthProvider> heldAfterSetup(MockClient client) async {
      final auth = providerWith(client);
      await expectLater(
        auth.login('boss@example.test', 'pw'),
        throwsA(isA<SecondFactorRequired>()),
      );
      await auth.confirmSecondFactorEnrolment('654321');
      expect(auth.secondFactorSessionHeld, isTrue);
      return auth;
    }

    test(
      'N1: an expired bearer (401) is refreshed once with the held refresh token, kept in memory, and the logout is sent again',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          confirmBody: {
            'accessToken': 'access-1',
            'refreshToken': 'refresh-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          },
          logoutStatuses: [401, 204],
          refresh: () => json({
            'accessToken': 'access-9',
            'refreshToken': 'refresh-9',
          }, 200),
        );
        final auth = await heldAfterSetup(b.client);

        await auth.cancelSecondFactor();
        await flush();

        expect(b.refreshes, [
          {'refreshToken': 'refresh-1'},
        ]);
        expect(b.logouts.map((l) => l.bearer), [
          'Bearer access-1',
          'Bearer access-9',
        ]);
        expect(b.logouts.last.body, {'refreshToken': 'refresh-9'});
        expect(stored(), isFalse, reason: 'nothing is ever stored');
        expect(secureStore.values, isNot(contains('access-9')));
        expect(secureStore.values, isNot(contains('refresh-9')));
        expect(auth.isAuthenticated, isFalse);
      },
    );

    test(
      'N1: a refused refresh ends it there: one refresh, no second logout, nothing stored',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          confirmBody: {
            'accessToken': 'access-1',
            'refreshToken': 'refresh-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          },
          logoutStatuses: [401],
        );
        final auth = await heldAfterSetup(b.client);

        await auth.cancelSecondFactor();
        await flush();

        expect(b.refreshes, hasLength(1));
        expect(b.logouts, hasLength(1));
        expect(stored(), isFalse);
      },
    );

    test('N1: a logout that succeeds first time never refreshes', () async {
      stubSecureStorageChannel(secureStore);
      final b = backend(
        confirmBody: {
          'accessToken': 'access-1',
          'refreshToken': 'refresh-1',
          'mustResetPassword': false,
          'recoveryCodes': codes,
        },
      );
      final auth = await heldAfterSetup(b.client);

      await auth.cancelSecondFactor();
      await flush();

      expect(b.refreshes, isEmpty);
      expect(b.logouts, hasLength(1));
    });

    test(
      'N3: a confirm 200 with no refresh token fails closed and is still revoked, with its access token alone',
      () async {
        stubSecureStorageChannel(secureStore);
        final b = backend(
          confirmBody: {
            'accessToken': 'access-1',
            'mustResetPassword': false,
            'recoveryCodes': codes,
          },
        );
        final auth = providerWith(b.client);
        await expectLater(
          auth.login('boss@example.test', 'pw'),
          throwsA(isA<SecondFactorRequired>()),
        );

        await expectLater(
          auth.confirmSecondFactorEnrolment('654321'),
          throwsA(isA<ApiException>()),
        );
        await flush();

        expect(auth.secondFactorSessionHeld, isFalse);
        expect(b.logouts, hasLength(1));
        expect(b.logouts.single.bearer, 'Bearer access-1');
        expect(b.logouts.single.body, isEmpty);
        expect(b.refreshes, isEmpty);
        expect(stored(), isFalse);
      },
    );
  });

  group(
    '#505 review M1, Android twin: a direct verify never drops an unrevoked session',
    () {
      final verifyChallenge = {
        'code': 'SECOND_FACTOR_REQUIRED',
        'requirement': 'verify',
        'challengeToken': 'mfc_verify',
      };

      ({MockClient client, List<String?> logoutBearers}) backend({
        Future<http.Response> Function()? me,
        void Function()? onLogin,
      }) {
        final logoutBearers = <String?>[];
        final client = MockClient((request) async {
          final path = request.url.path;
          if (path.endsWith('/auth/login')) {
            onLogin?.call();
            return json(verifyChallenge, 409);
          }
          if (path.endsWith('/auth/mfa/challenge/verify')) {
            return json({
              'accessToken': 'access-1',
              'refreshToken': 'refresh-1',
              'mustResetPassword': false,
            }, 200);
          }
          if (path.endsWith('/auth/mfa/challenge/cancel')) {
            return http.Response('', 204);
          }
          if (path.endsWith('/auth/logout')) {
            logoutBearers.add(
              request.headers['Authorization'] ??
                  request.headers['authorization'],
            );
            return http.Response('', 204);
          }
          if (path.endsWith('/auth/me') && me != null) return me();
          return appRoutes(path) ?? http.Response('not found', 404);
        });
        return (client: client, logoutBearers: logoutBearers);
      }

      Future<void> flush() =>
          Future<void>.delayed(const Duration(milliseconds: 20));

      test(
        'cancel while the account loads after verify: nothing stored, and that session is revoked',
        () async {
          stubSecureStorageChannel(secureStore);
          final release = Completer<void>();
          final arrived = Completer<void>();
          final b = backend(
            me: () async {
              if (!arrived.isCompleted) arrived.complete();
              await release.future;
              return json(fakeUserJson(), 200);
            },
          );
          final auth = providerWith(b.client);
          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );

          final inFlight = auth.verifySecondFactor('123456');
          await arrived.future;
          await auth.cancelSecondFactor();
          release.complete();
          await inFlight;
          await flush();

          expect(auth.isAuthenticated, isFalse);
          expect(auth.user, isNull);
          expect(stored(), isFalse);
          expect(b.logoutBearers, ['Bearer access-1']);
        },
      );

      test(
        'an account load failure after a direct verify revokes that session',
        () async {
          stubSecureStorageChannel(secureStore);
          final b = backend(
            me: () async => json({'message': 'Internal server error'}, 500),
          );
          final auth = providerWith(b.client);
          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );

          await expectLater(
            auth.verifySecondFactor('123456'),
            throwsA(isA<ApiException>()),
          );
          await flush();

          expect(auth.isAuthenticated, isFalse);
          expect(stored(), isFalse);
          expect(b.logoutBearers, ['Bearer access-1']);
        },
      );

      test(
        'a new sign-in cannot start while a verify is still loading the account (so a late load can never wipe a newer session)',
        () async {
          stubSecureStorageChannel(secureStore);
          final release = Completer<void>();
          final arrived = Completer<void>();
          var logins = 0;
          final b = backend(
            me: () async {
              if (!arrived.isCompleted) arrived.complete();
              await release.future;
              return json(fakeUserJson(), 200);
            },
            onLogin: () => logins++,
          );
          final auth = providerWith(b.client);
          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );
          final inFlight = auth.verifySecondFactor('123456');
          await arrived.future;

          await auth.login('boss@example.test', 'pw');
          expect(
            logins,
            1,
            reason: 'the second sign-in is refused while one is in flight',
          );

          release.complete();
          await inFlight;
          expect(auth.isAuthenticated, isTrue);
          expect(secureStore['rab.accessToken'], 'access-1');
        },
      );

      test(
        're-review item 1: /auth/me 401, the refresh rewrites the pair, then /auth/me 500 — nothing stored, session revoked',
        () async {
          stubSecureStorageChannel(secureStore);
          var meCalls = 0;
          var refreshes = 0;
          final logoutBearers = <String?>[];
          final client = MockClient((request) async {
            final path = request.url.path;
            if (path.endsWith('/auth/login')) return json(verifyChallenge, 409);
            if (path.endsWith('/auth/mfa/challenge/verify')) {
              return json({
                'accessToken': 'access-1',
                'refreshToken': 'refresh-1',
                'mustResetPassword': false,
              }, 200);
            }
            if (path.endsWith('/auth/refresh')) {
              refreshes++;
              return json({
                'accessToken': 'access-2',
                'refreshToken': 'refresh-2',
              }, 200);
            }
            if (path.endsWith('/auth/me')) {
              meCalls++;
              return meCalls == 1
                  ? json({'message': 'expired'}, 401)
                  : json({'message': 'Internal server error'}, 500);
            }
            if (path.endsWith('/auth/logout')) {
              logoutBearers.add(
                request.headers['Authorization'] ??
                    request.headers['authorization'],
              );
              return http.Response('', 204);
            }
            return appRoutes(path) ?? http.Response('not found', 404);
          });
          final auth = providerWith(client);
          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );

          await expectLater(
            auth.verifySecondFactor('123456'),
            throwsA(isA<ApiException>()),
          );
          await flush();

          expect(refreshes, 1, reason: 'the pair really was rewritten');
          expect(meCalls, 2);
          expect(auth.isAuthenticated, isFalse);
          expect(stored(), isFalse);
          expect(logoutBearers, isNotEmpty);
        },
      );

      test(
        're-review item 4: restored into reauthRequired, a direct verify whose /auth/me fails stores nothing',
        () async {
          secureStore['rab.accessToken'] = 'stored-access';
          secureStore['rab.refreshToken'] = 'stored-refresh';
          stubSecureStorageChannel(secureStore);
          var meCalls = 0;
          final b = backend(
            me: () async {
              meCalls++;
              // The restore's load succeeds; the new sign-in's load fails.
              return meCalls == 1
                  ? json(fakeUserJson(), 200)
                  : json({'message': 'Internal server error'}, 500);
            },
          );
          final auth = providerWith(b.client);
          await auth.initialized;
          expect(auth.phase, AuthPhase.reauthRequired);
          expect(auth.user, isNotNull, reason: 'the earlier account is held');

          await expectLater(
            auth.login('boss@example.test', 'pw'),
            throwsA(isA<SecondFactorRequired>()),
          );
          await expectLater(
            auth.verifySecondFactor('123456'),
            throwsA(isA<ApiException>()),
          );
          await flush();

          expect(meCalls, 2);
          expect(stored(), isFalse);
          expect(b.logoutBearers, ['Bearer access-1']);
        },
      );
    },
  );
}

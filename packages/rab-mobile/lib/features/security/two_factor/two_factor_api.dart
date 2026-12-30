import 'dart:async' show TimeoutException;
import 'dart:io' show HandshakeException, SocketException;

import 'package:http/http.dart' as http;

import '../../../core/api/api_client.dart';
import '../../../core/auth/enrolment_material.dart';
import '../security_tokens.dart';

/// `GET /auth/mfa` (account security step 1, `MfaManagementService.status`).
/// Every value the screens show comes from here; nothing is counted or
/// assumed on the client.
class TwoFactorStatus {
  const TwoFactorStatus({
    required this.enabled,
    required this.enabledAt,
    required this.recoveryCodesRemaining,
    required this.recoveryCodesTotal,
    required this.enforced,
    required this.enrolmentAvailable,
    required this.hasPassword,
    required this.linkedProviders,
    required this.ssoReauthProviders,
  });

  final bool enabled;
  final DateTime? enabledAt;
  final int recoveryCodesRemaining;

  /// Size of a full set (10 while on, 0 while off). Never hard-coded here.
  final int recoveryCodesTotal;

  /// An enforcement flag applies: turning 2FA off is refused by the server.
  final bool enforced;

  /// New enrolments are allowed by this deployment.
  final bool enrolmentAvailable;

  /// False for a Google/Microsoft-only account: no password field is shown.
  final bool hasPassword;
  final List<String> linkedProviders;
  final List<String> ssoReauthProviders;

  bool get lowRecoveryCodes =>
      enabled && recoveryCodesRemaining <= SecurityTokens.lowRecoveryCodes;

  factory TwoFactorStatus.fromJson(Map<String, dynamic> json) {
    List<String> strings(Object? value) =>
        value is List ? value.whereType<String>().toList() : const [];
    int count(Object? value) => value is num ? value.toInt() : 0;
    return TwoFactorStatus(
      enabled: json['enabled'] == true,
      enabledAt: json['enabledAt'] is String
          ? DateTime.tryParse(json['enabledAt'] as String)
          : null,
      recoveryCodesRemaining: count(json['recoveryCodesRemaining']),
      recoveryCodesTotal: count(json['recoveryCodesTotal']),
      enforced: json['enforced'] == true,
      enrolmentAvailable: json['enrolmentAvailable'] == true,
      // Missing → ask for the password; the server decides either way.
      hasPassword: json['hasPassword'] != false,
      linkedProviders: strings(json['linkedProviders']),
      ssoReauthProviders: strings(json['ssoReauthProviders']),
    );
  }
}

/// The signed-in user's own second factor (`MfaController`, reachable from
/// both mobile apps since step 1). Transport only: every rule is the server's.
class TwoFactorApi {
  TwoFactorApi(this._api);
  final ApiClient _api;

  Future<TwoFactorStatus> status() async => TwoFactorStatus.fromJson(
    await _api.get('/auth/mfa') as Map<String, dynamic>,
  );

  /// Identity proof: [currentPassword], or — for an account with no password
  /// — none, and the server checks for a fresh grant of this session.
  Future<EnrolmentMaterial> startEnrolment({String? currentPassword}) async =>
      EnrolmentMaterial.fromJson(
        await _api.post(
              '/auth/mfa/enrolment',
              body: {'currentPassword': ?currentPassword},
            )
            as Map<String, dynamic>,
      );

  /// The first code from the authenticator → the ten recovery codes, shown once.
  Future<List<String>> confirmEnrolment(String code) async => _codes(
    await _api.post('/auth/mfa/enrolment/confirm', body: {'code': code}),
  );

  /// Owner rules R.2: [code] is a current authenticator code, and nothing
  /// else is sent. 403 `STEP_UP_MFA_REQUIRED` / `STEP_UP_MFA_INVALID`, 409
  /// `MFA_NOT_ENABLED`, 429 `MFA_RATE_LIMITED` (tw-be's contract).
  ///
  /// #578 review L-1: the server replaces the set and then answers, so when no
  /// usable answer arrives (no response, a gateway 502/504, or a 2xx with no
  /// codes) the old codes may already be gone. That throws
  /// [RecoveryCodesOutcomeUnknown]; nothing is ever re-sent automatically.
  Future<List<String>> regenerateRecoveryCodes({required String code}) async {
    try {
      return _codes(
        await _api.post('/auth/mfa/recovery-codes', body: {'code': code}),
      );
    } catch (error) {
      if (_noResponse(error) ||
          (error is ApiException &&
              (error.statusCode == 502 || error.statusCode == 504))) {
        throw const RecoveryCodesOutcomeUnknown();
      }
      rethrow;
    }
  }

  /// [code] is a current TOTP or one recovery code. Owner rules R.1 (26 Dec
  /// 21:00): turning off your own two-factor signs you out on all devices.
  /// - 200 `{signedOut: true}` → true: the server ended EVERY session of the
  ///   account, this one included. The caller must leave the signed-in app at
  ///   once.
  /// - 204 (an older server) → false: off, and this session stays.
  /// Only a literal `true` counts; a revoked session the app failed to notice
  /// still ends on its next request's 401. While the organisation requires
  /// two-factor the server refuses (403 `MFA_REQUIRED_BY_ORGANISATION`).
  Future<bool> disable({String? currentPassword, required String code}) async {
    final body = await _api.post(
      '/auth/mfa/disable',
      body: {'currentPassword': ?currentPassword, 'code': code},
    );
    return body is Map && body['signedOut'] == true;
  }

  static List<String> _codes(Object? body) {
    final codes = body is Map ? body['recoveryCodes'] : null;
    final list = codes is List ? codes.whereType<String>().toList() : null;
    // #578 review I-3: a list that is empty once non-strings are dropped
    // never opens a codes screen.
    if (list == null || list.isEmpty) {
      throw ApiException(502, 'Something went wrong. Please try again.');
    }
    return list;
  }
}

/// No answer arrived: lost connection, TLS, or this client's own timeout (the
/// same set as the offline queue's `isNoResponseFailure`).
bool _noResponse(Object error) =>
    error is SocketException ||
    error is HandshakeException ||
    error is http.ClientException ||
    error is TimeoutException ||
    error is ApiTimeoutException;

/// New recovery codes were asked for, but no usable answer arrived, so the
/// server may already have replaced the old set (#578 review L-1).
class RecoveryCodesOutcomeUnknown implements Exception {
  const RecoveryCodesOutcomeUnknown();
}

enum TwoFactorFailureField { none, password, code }

/// A refusal from a two-factor management route, mapped to what the screen
/// shows and which input it belongs to. The messages are the server's stable
/// codes turned into the design's wording; nothing is guessed.
class TwoFactorFailure {
  const TwoFactorFailure(
    this.message, {
    this.field = TwoFactorFailureField.none,
  });
  final String message;
  final TwoFactorFailureField field;

  static const wrongPassword =
      'That password didn’t work. Check it and try again.';
  static const wrongCode =
      'That code didn’t work. Check your authenticator app and try again.';

  /// Microsoft re-authentication exists only on the web console (TO-3/P6),
  /// so a no-password account can prove itself here only with the fresh
  /// sign-in grant the server accepts shortly after signing in.
  static const webOnlyProof =
      'Your account signs in with Google or Microsoft, so confirming it’s you '
      'happens on the Crewflow web console. Make this change there, or try '
      'again here right after signing in.';

  /// Owner rules R.1: while the organisation's "Require two-factor" switch is
  /// on, a member can't turn two-factor off.
  static const requiredByOrganisation =
      'Your organisation requires two-factor authentication for your account, '
      'so it can’t be turned off.';

  /// An older server still asking a code-only action (R.2) for a sign-in
  /// window: signing in again opens one.
  static const signInAgain =
      'For your security, sign out and sign back in, then try again.';
  static const codeNeeded =
      'Enter the 6-digit code from your authenticator app.';

  /// New recovery codes only: the reply was lost after the server may have
  /// replaced the set (#578 review L-1).
  static const recoveryCodesUncertain =
      'We couldn’t confirm this. Your previous recovery codes may no longer '
      'work. Get new codes again now.';

  /// [identity] is false for an action that takes a code only (new recovery
  /// codes, R.2): no password is asked, so a refusal never points at one.
  static TwoFactorFailure from(
    Object error, {
    required bool hasPassword,
    bool identity = true,
  }) {
    if (error is RecoveryCodesOutcomeUnknown) {
      return const TwoFactorFailure(recoveryCodesUncertain);
    }
    if (error is ApiException) {
      final code = error.code;
      if (!identity) {
        if (code == 'STEP_UP_REQUIRED') {
          return const TwoFactorFailure(signInAgain);
        }
        if (code == 'STEP_UP_MFA_REQUIRED') {
          return const TwoFactorFailure(
            codeNeeded,
            field: TwoFactorFailureField.code,
          );
        }
        if (error.statusCode == 403 && code == null) {
          return const TwoFactorFailure(signInAgain);
        }
      }
      switch (code) {
        case 'STEP_UP_MFA_INVALID':
        case 'MFA_CODE_INVALID':
          return const TwoFactorFailure(
            wrongCode,
            field: TwoFactorFailureField.code,
          );
        case 'STEP_UP_REQUIRED':
          return hasPassword
              ? const TwoFactorFailure(
                  'Enter your current password to continue.',
                  field: TwoFactorFailureField.password,
                )
              : const TwoFactorFailure(webOnlyProof);
        case 'MFA_REQUIRED_BY_ORGANISATION':
        // An older server's name for the same refusal.
        case 'MFA_REQUIRED_BY_POLICY':
          return const TwoFactorFailure(requiredByOrganisation);
        case 'MFA_ENROLMENT_DISABLED':
        case 'MFA_ALREADY_ENABLED':
        case 'MFA_NOT_ENABLED':
          return TwoFactorFailure(error.userMessage);
      }
      // The password refusal is a plain 403 with no code (StepUpReauthService).
      if (error.statusCode == 403 && code == null && hasPassword) {
        return const TwoFactorFailure(
          wrongPassword,
          field: TwoFactorFailureField.password,
        );
      }
      return TwoFactorFailure(error.userMessage);
    }
    // Offline, TLS and timeout failures read as "Connection lost…".
    return TwoFactorFailure(userMessageFor(error));
  }
}

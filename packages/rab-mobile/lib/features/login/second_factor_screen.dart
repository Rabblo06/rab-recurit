import 'dart:async';

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../../core/api/api_client.dart';
import '../../core/auth/auth_provider.dart';
import '../../core/auth/enrolment_material.dart';
import '../../core/services/security_platform.dart';
import '../../core/widgets/recovery_code_grid.dart';
import '../security/security_tokens.dart';
import '../security/widgets/otp_code_field.dart';
import '../security/widgets/security_icon.dart';
import '../security/widgets/security_kit.dart';

/// How the verification screen was left.
enum SecondFactorOutcome { signedIn, backToSignIn }

enum _View {
  code,
  recovery,
  expired,
  locked,
  enrolIntro,
  enrolConnect,
  enrolCodes,
  turnedOff,

  /// Shown while a held session is being stored: no secret on screen, so the
  /// last painted frame (the login → home curtain's snapshot) holds none.
  finishing,
}

/// tw-be contract §7.4b: two-factor is never removed silently. Same words as
/// the web. The server also emails the member; this screen sends nothing.
const kTwoFactorTurnedOffLine =
    'Two-factor authentication was turned off for your account. Set it up again in Settings → Security.';

/// The same line on the setup that follows when the organisation requires it.
const kTwoFactorTurnedOffSetupNowLine =
    'Two-factor authentication was turned off for your account. Your organisation requires it, so set it up again now to finish signing in.';

/// Design states `code`, `invalid`, `recovery` and `expired` (M7–M10): the
/// second step of a challenged sign-in, pushed by the login sheet when
/// [AuthProvider.login] throws [SecondFactorRequired]. All auth logic stays in
/// [AuthProvider] (`verifySecondFactor` / `cancelSecondFactor`); this screen
/// only collects the code and maps the server's stable failure codes:
///  - `MFA_CODE_INVALID` + `attemptsRemaining` → stay, show the server's count
///    (0 → "Let's start again");
///  - `MFA_CHALLENGE_EXPIRED` → expired; `MFA_CHALLENGE_EXHAUSTED` → locked;
///  - 429 (`MFA_RATE_LIMITED`) → a cooldown with the server's Retry-After.
/// Nothing is stored until the server accepts the code.
///
/// Owner 2026-12-26 (like Twenty's PROVISION_REQUIRED): when the server asks
/// for `enroll` (the organisation requires two-factor and the account has
/// none), the setup happens right here: intro → connect the authenticator and
/// confirm the first code → save the recovery codes → Continue. The session
/// the server issues at the confirm is held in memory by [AuthProvider] until
/// the codes are saved, so the app cannot move on past them. An issued
/// recovery code that turned two-factor off says so before the sign-in ends.
class SecondFactorScreen extends StatefulWidget {
  const SecondFactorScreen({super.key, this.email});

  /// The email typed on the password step (the design's account chip).
  final String? email;

  @override
  State<SecondFactorScreen> createState() => _SecondFactorScreenState();
}

class _SecondFactorScreenState extends State<SecondFactorScreen> {
  final _code = TextEditingController();
  final _recovery = TextEditingController();
  late _View _view;

  /// The server said (`twoFactorTurnedOff: true`) an issued recovery code
  /// turned two-factor off; the setup intro says so.
  bool _turnedOffBeforeSetup = false;
  EnrolmentMaterial? _material;
  List<String> _codes = const [];
  bool _saved = false;
  bool _leaveBlocked = false;
  bool _launchFailed = false;

  /// The server's own reason when it ended the challenge (already set up,
  /// wrong step) or when finishing failed; null = the default restart copy.
  String? _restartReason;
  bool _busy = false;
  bool _invalid = false;
  String? _error;
  DateTime? _cooldownUntil;
  Timer? _cooldownTimer;

  @override
  void initState() {
    super.initState();
    final auth = context.read<AuthProvider>();
    _view = auth.secondFactorRequirement == 'enroll'
        ? _View.enrolIntro
        : _View.code;
    _turnedOffBeforeSetup = auth.twoFactorTurnedOff;
  }

  @override
  void dispose() {
    _cooldownTimer?.cancel();
    _code.dispose();
    _recovery.dispose();
    super.dispose();
  }

  bool get _coolingDown =>
      _cooldownUntil != null && _cooldownUntil!.isAfter(DateTime.now());

  /// Never re-sends the code the server just rejected (it is still shown in
  /// red until the user changes it).
  bool get _canVerify =>
      !_busy &&
      !_coolingDown &&
      !_invalid &&
      (_view == _View.recovery
          ? _recovery.text.trim().length >= OtpCodeField.length
          : _code.text.length == OtpCodeField.length);

  bool get _canConfirm =>
      !_busy &&
      !_coolingDown &&
      !_invalid &&
      _code.text.length == OtpCodeField.length;

  Future<void> _verify() async {
    if (!_canVerify) return;
    final auth = context.read<AuthProvider>();
    final code = _view == _View.recovery
        ? _recovery.text.trim().toUpperCase()
        : _code.text;
    setState(() {
      _busy = true;
      _error = null;
      _invalid = false;
    });
    try {
      await auth.verifySecondFactor(code);
      if (!mounted) return;
      if (auth.secondFactorSessionHeld && auth.twoFactorTurnedOff) {
        // An issued recovery code: the server turned two-factor off. Say so
        // before the sign-in finishes.
        _code.clear();
        _recovery.clear();
        setState(() {
          _busy = false;
          _view = _View.turnedOff;
        });
        return;
      }
      // Success: the server issued the session. Leave; AuthFlowShell / the
      // root gate move on from AuthProvider.phase.
      if (!auth.secondFactorPending && auth.user != null) {
        Navigator.of(context).pop(SecondFactorOutcome.signedIn);
        return;
      }
      setState(() => _busy = false);
    } on SecondFactorRequired {
      // tw-be contract §7.4b: the issued recovery code reset the factor and
      // the organisation requires one; the server handed over a new `enroll`
      // challenge. Setup continues here.
      if (!mounted) return;
      _code.clear();
      _recovery.clear();
      setState(() {
        _busy = false;
        _error = null;
        _invalid = false;
        _turnedOffBeforeSetup = auth.twoFactorTurnedOff;
        _view = _View.enrolIntro;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      _handleFailure(e, auth);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error =
            'Unable to reach the server. Check your connection and try again.';
      });
    }
  }

  void _handleFailure(ApiException e, AuthProvider auth) {
    setState(() {
      _busy = false;
      if (e.code == 'MFA_CODE_INVALID') {
        final remaining = e.body?['attemptsRemaining'];
        if (remaining is num && remaining <= 0) {
          _view = _View.locked;
          return;
        }
        _invalid = true;
        _error = _invalidMessage(remaining is num ? remaining.toInt() : null);
        final field = _view == _View.recovery ? _recovery : _code;
        field.selection = TextSelection(
          baseOffset: 0,
          extentOffset: field.text.length,
        );
        return;
      }
      if (e.statusCode == 429) {
        _error = e.message;
        _startCooldown(e.retryAfterSeconds ?? 60);
        return;
      }
      if (!auth.secondFactorPending) {
        _view = e.code == 'MFA_CHALLENGE_EXHAUSTED'
            ? _View.locked
            : _View.expired;
        // Already set up elsewhere, or the wrong step: the server's own words.
        if (e.code == 'MFA_ALREADY_ENABLED' || e.code == 'MFA_WRONG_STEP') {
          _restartReason = e.userMessage;
        }
        return;
      }
      _error = e.userMessage;
    });
  }

  Future<void> _startEnrolment() async {
    if (_busy) return;
    final auth = context.read<AuthProvider>();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final material = EnrolmentMaterial.fromJson(
        await auth.startSecondFactorEnrolment(),
      );
      if (!mounted) return;
      if (material.otpauthUri.isEmpty || material.compactKey.isEmpty) {
        setState(() {
          _busy = false;
          _error = 'Unable to sign in right now. Please try again.';
        });
        return;
      }
      setState(() {
        _busy = false;
        _material = material;
        _launchFailed = false;
        _view = _View.enrolConnect;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      _handleFailure(e, auth);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error =
            'Unable to reach the server. Check your connection and try again.';
      });
    }
  }

  Future<void> _openAuthenticator() async {
    final uri = Uri.tryParse(_material?.otpauthUri ?? '');
    final opened =
        uri != null &&
        uri.scheme == 'otpauth' &&
        await SecurityPlatform.instance.openAuthenticator(uri);
    if (mounted) setState(() => _launchFailed = !opened);
  }

  Future<void> _copyKey() async {
    final key = _material?.compactKey;
    if (key == null) return;
    await SecurityPlatform.instance.copySensitive(key);
    if (mounted) showSecuritySnack(context, 'Setup key copied');
  }

  Future<void> _confirmEnrolment() async {
    if (!_canConfirm) return;
    final auth = context.read<AuthProvider>();
    setState(() {
      _busy = true;
      _error = null;
      _invalid = false;
    });
    try {
      final codes = await auth.confirmSecondFactorEnrolment(_code.text);
      if (!mounted) return;
      _code.clear();
      setState(() {
        _busy = false;
        _codes = codes;
        _saved = false;
        _leaveBlocked = false;
        _material = null;
        _view = _View.enrolCodes;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.statusCode == 502 && !auth.secondFactorPending) {
        setState(() {
          _busy = false;
          _restartReason = e.message;
          _view = _View.expired;
        });
        return;
      }
      _handleFailure(e, auth);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error =
            'Unable to reach the server. Check your connection and try again.';
      });
    }
  }

  String get _codesText =>
      'Crewflow recovery codes\n\n${_codes.join('\n')}\n\nEach code works once.';

  Future<void> _shareCodes() => SecurityPlatform.instance.shareText(
    _codesText,
    subject: 'Crewflow recovery codes',
  );

  Future<void> _copyCodes() async {
    await SecurityPlatform.instance.copySensitive(_codesText);
    if (mounted) showSecuritySnack(context, 'Recovery codes copied');
  }

  /// The codes are saved, or the turned-off notice was read: the session the
  /// server already issued becomes the stored one. Once, never retried here.
  Future<void> _finishHeld() async {
    if (_busy) return;
    if (_view == _View.enrolCodes && !_saved) return;
    final auth = context.read<AuthProvider>();
    final navigator = Navigator.of(context);
    // Review M1: take the codes (and the secure window) off screen and let
    // that frame paint BEFORE the sign-in completes, so the home transition
    // can never snapshot or redraw them.
    setState(() {
      _busy = true;
      _codes = const [];
      _view = _View.finishing;
    });
    await WidgetsBinding.instance.endOfFrame;
    if (!mounted) return;
    try {
      await auth.finishHeldSignIn();
      if (!mounted) return;
      if (auth.user != null) {
        navigator.pop(SecondFactorOutcome.signedIn);
        return;
      }
      throw StateError('not signed in');
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _codes = const [];
        _restartReason =
            'We couldn’t finish signing you in. Sign in with your password again to continue.';
        _view = _View.expired;
      });
    }
  }

  static String _invalidMessage(int? remaining) {
    const base = 'That code didn’t work. Check your app and try again.';
    if (remaining == null) return base;
    return '$base $remaining ${remaining == 1 ? 'try' : 'tries'} left.';
  }

  void _startCooldown(int seconds) {
    _cooldownUntil = DateTime.now().add(Duration(seconds: seconds));
    _cooldownTimer?.cancel();
    _cooldownTimer = Timer(Duration(seconds: seconds), () {
      if (mounted) setState(() => _cooldownUntil = null);
    });
  }

  Future<void> _backToSignIn() async {
    final navigator = Navigator.of(context);
    await context.read<AuthProvider>().cancelSecondFactor();
    if (mounted) navigator.pop(SecondFactorOutcome.backToSignIn);
  }

  void _showView(_View view) => setState(() {
    _view = view;
    _error = null;
    _invalid = false;
  });

  void _onBack() {
    if (_busy) return;
    switch (_view) {
      case _View.recovery:
        _showView(_View.code);
      case _View.enrolCodes:
        // Shown once: leaving is held until the codes are saved.
        if (_saved) {
          _finishHeld();
        } else {
          setState(() => _leaveBlocked = true);
        }
      case _View.turnedOff:
        // Back never signs in (review L4): it drops and revokes the held
        // session and returns to the password step. Only Continue signs in.
        _backToSignIn();
      case _View.finishing:
        break;
      default:
        _backToSignIn();
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: false,
    onPopInvokedWithResult: (didPop, _) {
      if (!didPop) _onBack();
    },
    child: switch (_view) {
      _View.code => _codeView(),
      _View.recovery => _recoveryView(),
      _View.expired || _View.locked => _restartView(),
      _View.enrolIntro => _enrolIntroView(),
      _View.enrolConnect => _enrolConnectView(),
      _View.enrolCodes => _enrolCodesView(),
      _View.turnedOff => _turnedOffView(),
      _View.finishing => _finishingView(),
    },
  );

  Widget _enrolIntroView() => SecurityPage(
    title: 'Set up 2FA',
    onBack: _onBack,
    body: [
      const SecurityEmblem(SecurityGlyph.shield),
      const SecurityHeading(
        title: 'Set up two-factor authentication',
        body:
            'Your organisation requires a second step for this account. You’ll need an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password.',
      ),
      if (_turnedOffBeforeSetup)
        const SecurityNotice(
          kTwoFactorTurnedOffSetupNowLine,
          kind: SecurityNoticeKind.warning,
        ),
      if (_error != null)
        SecurityNotice(_error!, kind: SecurityNoticeKind.error),
    ],
    actions: [
      SecurityButton(
        label: 'Set up now',
        busy: _busy,
        onPressed: _busy || _coolingDown ? null : _startEnrolment,
      ),
      SecurityLink(
        label: 'Back to sign in',
        onPressed: _busy ? null : _backToSignIn,
      ),
    ],
  );

  Widget _enrolConnectView() {
    final material = _material;
    final account = material?.accountName;
    return SecureWindow(
      child: SecurityPage(
        title: 'Set up 2FA',
        onBack: _onBack,
        body: [
          const SecurityStepIndicator(step: 2),
          const SecurityEmblem(SecurityGlyph.phone),
          const SecurityHeading(
            title: 'Connect your authenticator',
            body:
                'Open an authenticator on this phone, or copy the setup key into your preferred app.',
          ),
          SecurityButton(
            label: 'Open authenticator app',
            glyph: SecurityGlyph.arrow,
            kind: SecurityButtonKind.secondary,
            onPressed: _openAuthenticator,
          ),
          if (_launchFailed)
            const SecurityNotice(
              'No authenticator app opened. Copy the setup key into your app instead.',
              kind: SecurityNoticeKind.warning,
            ),
          if (material != null)
            SetupKeyBox(manualKey: material.manualKey, onCopy: _copyKey),
          if (account != null)
            Text('Account · $account', style: SecurityType.of(context).tiny),
          OtpCodeField(
            controller: _code,
            error: _invalid,
            enabled: !_busy,
            onChanged: (_) => setState(() => _invalid = false),
          ),
          if (_error != null)
            SecurityNotice(_error!, kind: SecurityNoticeKind.error),
        ],
        actions: [
          SecurityButton(
            label: 'Confirm code',
            busy: _busy,
            onPressed: _canConfirm ? _confirmEnrolment : null,
          ),
          SecurityLink(
            label: 'Back to sign in',
            onPressed: _busy ? null : _backToSignIn,
          ),
        ],
      ),
    );
  }

  Widget _enrolCodesView() => SecureWindow(
    child: SecurityPage(
      title: 'Set up 2FA',
      onBack: _onBack,
      body: [
        const SecurityStepIndicator(step: 3),
        const SecurityNotice(
          'Two-factor authentication is on.',
          kind: SecurityNoticeKind.success,
        ),
        const SecurityHeading(
          title: 'Save your recovery codes',
          body:
              'Use a code if you lose access to your authenticator. Each works once, and won’t be shown again.',
        ),
        RecoveryCodeGrid(codes: _codes),
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SecurityButton(
              label: 'Share or save codes',
              glyph: SecurityGlyph.download,
              kind: SecurityButtonKind.secondary,
              onPressed: _shareCodes,
            ),
            const SizedBox(height: 2),
            SecurityLink(label: 'Copy codes', onPressed: _copyCodes),
          ],
        ),
        SecurityCheckRow(
          value: _saved,
          label: 'I’ve saved these codes somewhere safe.',
          onChanged: (value) => setState(() {
            _saved = value;
            if (value) _leaveBlocked = false;
          }),
        ),
        if (_leaveBlocked)
          const SecurityNotice(
            'Save your codes and tick the box before you leave. They won’t be shown again.',
            kind: SecurityNoticeKind.warning,
          ),
      ],
      actions: [
        SecurityButton(
          label: 'Continue',
          busy: _busy,
          onPressed: _saved && !_busy ? _finishHeld : null,
          semanticsHint: _saved
              ? null
              : 'Tick “I’ve saved these codes somewhere safe” first',
        ),
      ],
    ),
  );

  Widget _finishingView() => const SecurityPage(
    title: 'Verification',
    body: [
      SecurityEmblem(SecurityGlyph.shield),
      SecurityHeading(title: 'Signing you in', body: 'One moment…'),
    ],
  );

  Widget _turnedOffView() => SecurityPage(
    title: 'Verification',
    onBack: _onBack,
    body: const [
      SecurityEmblem(SecurityGlyph.shield),
      SecurityHeading(
        title: 'Two-factor authentication is off',
        body: kTwoFactorTurnedOffLine,
      ),
    ],
    actions: [
      SecurityButton(
        label: 'Continue',
        busy: _busy,
        onPressed: _busy ? null : _finishHeld,
      ),
    ],
  );

  Widget _codeView() => SecurityPage(
    title: 'Verification',
    onBack: _onBack,
    body: [
      const SecurityEmblem(SecurityGlyph.shield),
      const SecurityHeading(
        title: 'Verify your sign-in',
        body:
            'Open your authenticator app and enter the 6-digit code for Crewflow.',
      ),
      if (widget.email != null && widget.email!.isNotEmpty)
        Text(
          widget.email!,
          style: TextStyle(
            fontSize: 12,
            height: 1.5,
            color: SecurityColors.of(context).mutedOnTint,
          ),
        ),
      OtpCodeField(
        controller: _code,
        autofocus: true,
        error: _invalid,
        enabled: !_busy,
        onChanged: (_) => setState(() => _invalid = false),
      ),
      if (_error != null)
        SecurityNotice(_error!, kind: SecurityNoticeKind.error),
    ],
    actions: [
      SecurityButton(
        label: 'Verify',
        busy: _busy,
        onPressed: _canVerify ? _verify : null,
      ),
      SecurityLink(
        label: 'Use a recovery code',
        onPressed: _busy ? null : () => _showView(_View.recovery),
      ),
    ],
  );

  Widget _recoveryView() => SecurityPage(
    title: 'Verification',
    onBack: _onBack,
    body: [
      const SecurityEmblem(SecurityGlyph.key),
      const SecurityHeading(
        title: 'Use a recovery code',
        body:
            'Enter one of the codes you saved when you turned on two-factor authentication.',
      ),
      SecurityTextField(
        fieldKey: const ValueKey('recovery-code'),
        label: 'Recovery code',
        controller: _recovery,
        hint: 'XXXX-XXXX-XXXX-XXXX',
        autofocus: true,
        error: _invalid,
        enabled: !_busy,
        keyboardType: TextInputType.visiblePassword,
        textCapitalization: TextCapitalization.characters,
        onChanged: (_) => setState(() => _invalid = false),
        onSubmitted: (_) => _verify(),
      ),
      if (_error != null)
        SecurityNotice(_error!, kind: SecurityNoticeKind.error)
      else
        const SecurityNotice('Each code can only be used once.'),
    ],
    actions: [
      SecurityButton(
        label: 'Verify recovery code',
        busy: _busy,
        onPressed: _canVerify ? _verify : null,
      ),
      SecurityLink(
        label: 'Use an authenticator code instead',
        onPressed: _busy ? null : () => _showView(_View.code),
      ),
    ],
  );

  /// One screen for an expired and a used-up challenge (the design merges
  /// them on mobile). No TTL number: the server sends none.
  Widget _restartView() {
    final locked = _view == _View.locked;
    return SecurityPage(
      title: 'Verification',
      onBack: _backToSignIn,
      body: [
        const SecurityEmblem(SecurityGlyph.refresh),
        SecurityHeading(
          title: 'Let’s start again',
          body:
              _restartReason ??
              (locked
                  ? 'Too many incorrect codes were entered. Sign in with your password again to continue.'
                  : 'Your verification session has expired. Sign in with your password again to continue.'),
        ),
        SecurityNotice(
          locked
              ? 'Verification is temporarily unavailable for this session.'
              : 'Verification sessions expire after a few minutes.',
          kind: SecurityNoticeKind.warning,
        ),
      ],
      actions: [
        SecurityButton(label: 'Back to sign in', onPressed: _backToSignIn),
        const SecurityCaption(
          'Lost your phone and codes?\nContact your workspace admin or Crewflow support.',
        ),
      ],
    );
  }
}

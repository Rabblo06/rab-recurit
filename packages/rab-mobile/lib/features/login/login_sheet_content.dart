import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../../core/api/api_client.dart';
import '../../core/auth/auth_provider.dart';
import '../../core/theme/tokens.dart';
import '../../core/widgets/rab_auth_sheet.dart';
import '../../core/widgets/schedule_toast.dart';
import '../../core/widgets/schedule_feedback.dart';

import '../forgot_password/forgot_password_screen.dart';
import 'second_factor_screen.dart';
import 'update_required_screen.dart';

/// Login's sheet content — same `AuthProvider.login()` call and error
/// handling as before; only the presentation moved (out of its own
/// `Scaffold` and into `AuthSheet`, staggered in via [reveal]).
class LoginSheetContent extends StatefulWidget {
  const LoginSheetContent({
    super.key,
    required this.reveal,
    this.reasonBanner,
    this.revealAnimation,
    this.onBiometric,
  });

  final double reveal;
  final VoidCallback? onBiometric;
  final Animation<double>? revealAnimation;
  final String? reasonBanner;

  @override
  State<LoginSheetContent> createState() => _LoginSheetContentState();
}

class _LoginSheetContentState extends State<LoginSheetContent> {
  static const _checkingMessage = 'Checking your credentials...';
  static const _checkingTitle = 'Signing in';
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  String _error = '';
  bool _loading = false;
  bool _obscurePassword = true;
  Timer? _cooldownTimer;
  DateTime? _cooldownUntil;
  bool get _coolingDown => _cooldownUntil?.isAfter(DateTime.now()) ?? false;

  @override
  void initState() {
    super.initState();
    _emailController.text = context.read<AuthProvider>().rememberedEmail ?? '';
  }

  @override
  void dispose() {
    _cooldownTimer?.cancel();
    _emailController.dispose();
    _passwordController.dispose();
    super.dispose();
  }

  bool get _canSubmit =>
      _emailController.text.trim().isNotEmpty &&
      _passwordController.text.isNotEmpty &&
      !_loading &&
      !_coolingDown;

  Future<void> _signIn() async {
    if (!_canSubmit) return;
    setState(() {
      _error = '';
      _loading = true;
    });
    final overlay = ScheduleToast.overlayOf(context);
    final auth = context.read<AuthProvider>();
    if (overlay != null) {
      ScheduleToast.showOn(
        overlay,
        _checkingMessage,
        title: _checkingTitle,
        duration: const Duration(seconds: 30),
      );
    }
    final email = _emailController.text.trim();
    Widget? next;
    try {
      await context.read<AuthProvider>().login(email, _passwordController.text);
      // `AuthFlowShell` reacts to `AuthProvider.phase` on its own — no
      // Navigator pop needed here, unlike the old pushed-route version.
    } on SecondFactorRequired {
      // Account security: verification is its own full screen (design
      // M7–M10); the challenge itself stays in AuthProvider, in memory only.
      next = SecondFactorScreen(email: email);
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.statusCode == 409 && e.code == 'CLIENT_UPDATE_REQUIRED') {
        // No challenge and no session exist (design M11).
        next = UpdateRequiredScreen(
          updateUrl: e.body?['updateUrl'],
          message: e.body?['message'],
        );
        return;
      }
      if (e.statusCode == 429) {
        _cooldownUntil = DateTime.now().add(
          Duration(seconds: e.retryAfterSeconds ?? 60),
        );
        _cooldownTimer?.cancel();
        _cooldownTimer = Timer.periodic(const Duration(seconds: 1), (timer) {
          if (!mounted) {
            timer.cancel();
            return;
          }
          setState(() {});
          if (!_coolingDown) timer.cancel();
        });
      }
      setState(
        () => _error = e.statusCode == 401
            ? 'Invalid email or password.'
            : e.statusCode >= 500
            ? 'Unable to sign in right now. Please try again.'
            : e.message,
      );
    } on SocketException catch (_) {
      if (!mounted) return;
      setState(
        () => _error =
            'Unable to reach the server. Check your connection and try again.',
      );
    } catch (_) {
      if (mounted) {
        setState(
          () => _error =
              'Unable to reach the server. Check your connection and try again.',
        );
      }
    } finally {
      if (overlay != null && overlay.mounted) {
        // Only this sign-in's progress toast; any other toast stays.
        ScheduleToast.dismissMessageOn(
          overlay,
          _checkingMessage,
          title: _checkingTitle,
        );
        if (mounted && _error.isNotEmpty) {
          ScheduleToast.showOn(
            overlay,
            _error,
            title: 'Unable to sign in',
            kind: ScheduleMessageKind.error,
          );
        } else if (next is SecondFactorScreen) {
          ScheduleToast.showOn(
            overlay,
            'Complete verification to continue.',
            title: 'Verify your identity',
          );
        } else if (auth.phase == AuthPhase.authenticated) {
          ScheduleToast.showOn(
            overlay,
            'You are signed in.',
            title: 'Welcome back',
            kind: ScheduleMessageKind.success,
          );
        }
      }
      if (mounted) setState(() => _loading = false);
      if (mounted && next != null) unawaited(_open(next));
    }
  }

  /// Pushes the verification / update screen. Coming back from it (not signed
  /// in) returns to a clean password step: the challenge was abandoned there.
  Future<void> _open(Widget screen) async {
    final outcome = await Navigator.of(
      context,
    ).push<SecondFactorOutcome>(MaterialPageRoute(builder: (_) => screen));
    if (!mounted || outcome == SecondFactorOutcome.signedIn) return;
    setState(() {
      _error = '';
      _passwordController.clear();
    });
  }

  Widget _reveal(int index, Widget child) {
    Widget frame(double progress, Widget content) {
      final local = ((progress - index * 0.125) / 0.625).clamp(0.0, 1.0);
      return IgnorePointer(
        ignoring: local < 1,
        child: Opacity(
          opacity: local,
          child: Transform.translate(
            offset: Offset(
              0,
              (widget.revealAnimation == null ? 10 : 32) * (1 - local),
            ),
            child: content,
          ),
        ),
      );
    }

    final animation = widget.revealAnimation;
    if (animation == null) return frame(widget.reveal, child);
    return AnimatedBuilder(
      animation: animation,
      child: child,
      builder: (context, child) => frame(animation.value, child!),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final text = context.text;
    final form = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _reveal(0, const AuthWelcomeHeading()),
        const SizedBox(height: 26),
        Center(
          child: Text(
            widget.onBiometric != null
                ? 'Sign in with a password'
                : 'Sign in to your account',
            style: text.bodyMobile.copyWith(
              fontSize: 14,
              fontWeight: FontWeight.w500,
              color: const Color(0xFF171B19),
            ),
          ),
        ),
        const SizedBox(height: 25),
        if (widget.reasonBanner != null) ...[
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(AppSpace.s4),
            decoration: BoxDecoration(
              color: colors.bgSubtle,
              borderRadius: BorderRadius.circular(AppRadius.md),
            ),
            child: Row(
              children: [
                Icon(
                  Icons.shield_outlined,
                  size: 18,
                  color: colors.textSecondary,
                ),
                const SizedBox(width: AppSpace.s3),
                Expanded(
                  child: Text(
                    'For your security, please sign in again.',
                    style: text.label,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
        ],
        _reveal(
          1,
          _field(
            context,
            'EMAIL',
            _emailController,
            hint: 'you@example.com',
            keyboardType: TextInputType.emailAddress,
          ),
        ),
        const SizedBox(height: 18),
        _reveal(
          2,
          _field(
            context,
            'PASSWORD',
            _passwordController,
            hint: 'Your password',
            obscure: _obscurePassword,
            trailing: IconButton(
              tooltip: _obscurePassword ? 'Show' : 'Hide',
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints.tightFor(width: 40, height: 44),
              onPressed: () =>
                  setState(() => _obscurePassword = !_obscurePassword),
              icon: Icon(
                _obscurePassword
                    ? Icons.visibility_outlined
                    : Icons.visibility_off_outlined,
                size: 18,
                color: colors.textSecondary,
              ),
            ),
            topRight: TextButton(
              style: TextButton.styleFrom(
                padding: EdgeInsets.zero,
                minimumSize: const Size(0, 0),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute(
                  builder: (_) => ForgotPasswordScreen(
                    initialEmail: _emailController.text.trim(),
                  ),
                ),
              ),
              child: Text(
                'Forgot password?',
                style: text.label.copyWith(
                  fontSize: 11,
                  color: const Color(0xFF226856),
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
        ),
      ],
    );
    final action = _reveal(
      3,
      Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // The failure stays on the sheet (wrong credentials, 429 wait,
          // server fault) after the toast has gone, and also when there is
          // no overlay to show a toast on.
          if (_error.isNotEmpty) ...[
            Container(
              key: const ValueKey('login-error'),
              width: double.infinity,
              padding: const EdgeInsets.all(AppSpace.s3),
              decoration: BoxDecoration(
                color: colors.dangerSoft,
                borderRadius: BorderRadius.circular(AppRadius.sm),
              ),
              child: Text(
                _error,
                style: TextStyle(color: colors.danger, fontSize: 13),
              ),
            ),
            const SizedBox(height: 12),
          ],
          AuthPrimaryButton(
            label: _loading ? 'Signing in...' : 'Sign In',
            icon: Icons.key_outlined,
            busy: _loading,
            onPressed: _canSubmit ? _signIn : null,
          ),
          if (widget.onBiometric != null)
            Center(
              child: TextButton.icon(
                onPressed: _loading ? null : widget.onBiometric,
                icon: const Icon(Icons.fingerprint, size: 18),
                label: const Text(
                  'Continue with biometrics',
                  style: TextStyle(fontWeight: FontWeight.w400),
                ),
                style: TextButton.styleFrom(
                  foregroundColor: const Color(0xFF171B19),
                  minimumSize: const Size(0, 48),
                ),
              ),
            ),
        ],
      ),
    );
    return AuthContentLayout(
      biometric: widget.onBiometric != null,
      children: [
        form,
        const SizedBox(height: 24),
        Padding(padding: EdgeInsets.zero, child: action),
        const SizedBox(height: 12),
      ],
    );
  }

  Widget _field(
    BuildContext context,
    String label,
    TextEditingController controller, {
    String? hint,
    bool obscure = false,
    TextInputType? keyboardType,
    Widget? trailing,
    Widget? topRight,
    Iterable<String>? autofillHints,
  }) {
    final text = context.text;
    return Padding(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                label,
                style: text.microLabel.copyWith(
                  fontSize: 10,
                  height: 1.2,
                  fontWeight: FontWeight.w500,
                  letterSpacing: 0.8,
                  color: const Color(0xFF777D78),
                ),
              ),
              if (topRight != null) Flexible(child: topRight),
            ],
          ),
          const SizedBox(height: 6),
          Container(
            constraints: BoxConstraints(
              minHeight: 44,
              maxHeight:
                  44 +
                  (MediaQuery.textScalerOf(context).scale(13) - 13).clamp(
                    0,
                    40,
                  ),
            ),
            padding: const EdgeInsets.only(left: 14, right: 4),
            decoration: BoxDecoration(
              color: const Color(0xFFFFFFFF),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: const Color(0xFFE1E5DE)),
            ),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    controller: controller,
                    obscureText: obscure,
                    keyboardType: keyboardType,
                    autofillHints: autofillHints,
                    autocorrect: false,
                    onChanged: (_) => setState(() {}),
                    style: text.bodyMobile.copyWith(
                      fontSize: 13,
                      color: const Color(0xFF171B19),
                    ),
                    decoration: InputDecoration(
                      hintText: hint,
                      hintStyle: const TextStyle(color: Color(0xFF92998B)),
                      filled: false,
                      border: InputBorder.none,
                      isDense: true,
                    ),
                  ),
                ),
                ?trailing,
              ],
            ),
          ),
        ],
      ),
    );
  }
}

import 'crew_spinner.dart';
import 'dart:math' as math;
import 'package:flutter/material.dart';

import '../theme/tokens.dart';
import '../../features/auth_flow/login_brand_header.dart';
import 'rab_round_back_button.dart';

/// The shared bottom sheet for every "docked" auth-flow step (Login,
/// Set Password, Biometric Setup, Biometric Unlock). [progress] is driven
/// externally by `AuthFlowShell`'s controller: 0 = fully below the physical
/// screen, 1 = docked at rest. Anchored into the bottom edge (extends
/// through the bottom safe area) rather than floating, per spec — no
/// rounded bottom corners, no margin around it.
/// Shared destination geometry for the morph and the docked sheet.
class AuthSheetGeometry {
  static double top(MediaQueryData media, {bool signIn = true}) {
    final available = media.size.height - media.viewInsets.bottom;
    final usable = available - media.viewPadding.top - media.viewPadding.bottom;
    return media.viewPadding.top + usable * (signIn ? 0.31 : 0.25);
  }
}

class AuthSheet extends StatefulWidget {
  const AuthSheet({
    super.key,
    required this.progress,
    required this.child,
    this.isLogin = false,
    this.isSetup = false,
    this.surfaceColor = Colors.white,
    this.onBack,
  });
  final double progress;
  final Widget child;
  final bool isLogin;
  final bool isSetup;
  final Color surfaceColor;
  final VoidCallback? onBack;

  @override
  State<AuthSheet> createState() => _AuthSheetState();
}

class _AuthSheetState extends State<AuthSheet> {
  bool _focused = false;
  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final reduced = MediaQuery.disableAnimationsOf(context);
    final expanded = _focused || media.viewInsets.bottom > 0;
    final content = Padding(
      padding: EdgeInsets.fromLTRB(
        24,
        widget.isSetup
            ? (media.size.height >= 640 ? 40 : 24)
            : widget.isLogin
            ? 34
            : 16,
        24,
        20 + (media.viewInsets.bottom > 0 ? 0 : media.viewPadding.bottom),
      ),
      child: widget.isLogin || widget.isSetup
          ? widget.child
          : SingleChildScrollView(child: widget.child),
    );
    final travel =
        media.size.height *
        (1 - Curves.easeOutCubic.transform(widget.progress.clamp(0.0, 1.0)));
    if (widget.isLogin || widget.isSetup) {
      // Animate only the shared header/form edge. Keyboard insets are applied
      // directly: the OS already animates them, so a second tween would lag.
      final target = (media.size.height * (expanded ? .17 : .38))
          .clamp(
            media.viewPadding.top + 56,
            math.max(
              media.viewPadding.top + 56,
              media.size.height - media.viewInsets.bottom - 120,
            ),
          )
          .toDouble();
      final theme = buildLightTheme();
      return Positioned.fill(
        child: Transform.translate(
          offset: Offset(0, travel),
          child: ColoredBox(
            color: Colors.white,
            child: Focus(
              onFocusChange: (value) {
                if (mounted && _focused != value) {
                  setState(() => _focused = value);
                }
              },
              child: Theme(
                data: theme.copyWith(
                  textTheme: theme.textTheme.apply(fontFamily: 'CrewflowArial'),
                ),
                child: DefaultTextStyle(
                  style: const TextStyle(
                    fontFamily: 'CrewflowArial',
                    color: Color(0xFF171B19),
                  ),
                  child: TweenAnimationBuilder<double>(
                    tween: Tween(end: target),
                    duration: reduced
                        ? Duration.zero
                        : const Duration(milliseconds: 450),
                    curve: const Cubic(.22, 1, .36, 1),
                    child: content,
                    builder: (context, top, child) => Stack(
                      children: [
                        Positioned(
                          top: 0,
                          left: 0,
                          right: 0,
                          height: top,
                          child: ClipRRect(
                            key: const ValueKey('login-header'),
                            borderRadius: const BorderRadius.vertical(
                              bottom: Radius.circular(42),
                            ),
                            child: ColoredBox(
                              color: Colors.black,
                              child: const LoginBrandHeader(),
                            ),
                          ),
                        ),
                        Positioned(
                          top: top,
                          left: 0,
                          right: 0,
                          bottom: media.viewInsets.bottom,
                          child: ColoredBox(
                            key: const ValueKey('login-form'),
                            color: Colors.white,
                            child: child,
                          ),
                        ),
                        if (widget.onBack != null)
                          Positioned(
                            left: 16,
                            top: media.viewPadding.top + 8,
                            child: RabRoundBackButton(
                              onPressed: widget.onBack!,
                              color: Colors.white,
                              backgroundColor: Colors.transparent,
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }
    return AnimatedPositioned(
      duration: reduced ? Duration.zero : const Duration(milliseconds: 450),
      curve: Curves.easeOutCubic,
      top: AuthSheetGeometry.top(media, signIn: widget.isSetup),
      left: 0,
      right: 0,
      bottom: media.viewInsets.bottom,
      child: Transform.translate(
        offset: Offset(0, travel),
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: widget.surfaceColor,
            borderRadius: BorderRadius.vertical(
              top: Radius.circular(widget.isSetup ? 28 : 32),
            ),
          ),
          child: content,
        ),
      ),
    );
  }
}

/// Applies the §19 content-stagger to a fixed list of children: each item
/// fades in + rises 10px, `staggerStep` later than the previous one, driven
/// by one overall [progress] value (already remapped by the caller so 0..1
/// spans just the reveal window, e.g. the sheet's own 0.7→1.0 travel).
class StaggeredReveal extends StatelessWidget {
  const StaggeredReveal({
    super.key,
    required this.progress,
    required this.children,
    this.staggerStep = 0.12,
    this.spacing = AppSpace.s5,
  });

  final double progress;
  final List<Widget> children;
  final double staggerStep;
  final double spacing;

  @override
  Widget build(BuildContext context) {
    final n = children.length;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (var i = 0; i < n; i++) ...[
          if (i > 0) SizedBox(height: spacing),
          Builder(
            builder: (context) {
              final delay = i * staggerStep;
              final span = 1 - (n - 1) * staggerStep;
              final local = span <= 0
                  ? progress
                  : ((progress - delay) / span).clamp(0.0, 1.0);
              return Opacity(
                opacity: local,
                child: Transform.translate(
                  offset: Offset(0, 10 * (1 - local)),
                  child: children[i],
                ),
              );
            },
          ),
        ],
      ],
    );
  }
}

// Scope opening typography to Login/Unlock.
bool _onLoginPanel(BuildContext context) =>
    context.findAncestorWidgetOfExactType<AuthSheet>()?.isLogin ?? false;

/// Shared sign-in primitives. These contain no authentication or storage logic.
class AuthWelcomeHeading extends StatelessWidget {
  const AuthWelcomeHeading({
    super.key,
    this.title = 'Welcome back',
    this.titleSize = 25,
    this.subtitleSize = 12,
  });
  final String title;
  final double titleSize;
  final double subtitleSize;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(
        title,
        style: context.text.pageTitle.copyWith(
          fontSize: titleSize,
          height: 1.15,
          fontWeight: _onLoginPanel(context)
              ? FontWeight.w500
              : FontWeight.w700,
          color: const Color(0xFF171B19),
        ),
      ),
      SizedBox(height: _onLoginPanel(context) ? 8 : 4),
      Text(
        'Log in to see your shifts.',
        style: context.text.bodyMobile.copyWith(
          fontSize: _onLoginPanel(context) ? 10 : subtitleSize,
          height: 1.3,
          color: const Color(0xFF226856),
        ),
      ),
    ],
  );
}

class AuthPrimaryButton extends StatelessWidget {
  const AuthPrimaryButton({
    super.key,
    required this.label,
    required this.icon,
    required this.onPressed,
    this.busy = false,
    this.radius = 12,
  });
  final String label;
  final IconData icon;
  final VoidCallback? onPressed;
  final bool busy;
  final double radius;
  @override
  Widget build(BuildContext context) => SizedBox(
    width: double.infinity,
    child: FilledButton(
      style: FilledButton.styleFrom(
        backgroundColor: const Color(0xFF050908),
        disabledBackgroundColor: const Color(0xFF050908),
        foregroundColor: Colors.white,
        disabledForegroundColor: Colors.white70,
        minimumSize: Size(0, _onLoginPanel(context) ? 47 : 50),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(
            _onLoginPanel(context) ? 13 : radius,
          ),
        ),
      ),
      onPressed: busy ? null : onPressed,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          if (busy)
            SizedBox(
              width: 18,
              height: 18,
              child: CrewSpinner(strokeWidth: 2, color: Colors.white),
            )
          else
            Icon(icon, size: 18),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              label,
              textAlign: TextAlign.center,
              style: context.text.bodyMobile.copyWith(
                fontSize: 14,
                color: Colors.white,
              ),
            ),
          ),
        ],
      ),
    ),
  );
}

class AuthFooterLine extends StatelessWidget {
  const AuthFooterLine({super.key, this.biometric = false});
  final bool biometric;
  @override
  Widget build(BuildContext context) => Row(
    mainAxisAlignment: MainAxisAlignment.center,
    children: [
      const Icon(
        Icons.verified_user_outlined,
        size: 13,
        color: Color(0xFF777D78),
      ),
      const SizedBox(width: 6),
      Flexible(
        child: Text(
          biometric
              ? 'Protected by your device biometrics.'
              : 'Get offers. Complete shifts. Get paid.',
          style: context.text.label.copyWith(
            fontSize: 10,
            color: const Color(0xFF777D78),
          ),
        ),
      ),
    ],
  );
}

/// Natural-height content with a low footer; scrolls when text/keyboard needs it.
/// Avoids IntrinsicHeight, whose estimates can clip width-constrained copy.
class AuthContentLayout extends StatelessWidget {
  const AuthContentLayout({
    super.key,
    required this.children,
    required this.biometric,
  });
  final List<Widget> children;
  final bool biometric;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => SingleChildScrollView(
      child: ConstrainedBox(
        constraints: BoxConstraints(minHeight: constraints.maxHeight),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: children,
            ),
            Padding(
              padding: const EdgeInsets.only(top: 24, bottom: 24),
              child: AuthFooterLine(biometric: biometric),
            ),
          ],
        ),
      ),
    ),
  );
}

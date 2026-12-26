import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../core/widgets/crewflow_identity.dart';

export '../../core/widgets/crewflow_identity.dart';

/// Existing root overlay; session-ready users bypass the opening immediately.
class PremiumSplash extends StatefulWidget {
  const PremiumSplash({
    super.key,
    required this.child,
    this.onComplete,
    this.enabled = true,
  });
  final Widget child;
  final VoidCallback? onComplete;
  final bool enabled;
  @override
  State<PremiumSplash> createState() => _PremiumSplashState();
}

class _PremiumSplashState extends State<PremiumSplash>
    with TickerProviderStateMixin, WidgetsBindingObserver {
  late final _clock = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2650),
  );
  late final _eyes = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2400),
  );
  bool _complete = false,
      _revealing = false,
      _foreground = true,
      _scheduled = false;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _clock.addListener(_tick);
  }

  void _tick() {
    if (!_revealing && _clock.value >= 1600 / 2650) {
      setState(() => _revealing = true);
    }
    if (!_complete && _clock.isCompleted) {
      _eyes.stop();
      setState(() => _complete = true);
      widget.onComplete?.call();
    }
  }

  void _sync() {
    if (!mounted) return;
    final reduced = MediaQuery.disableAnimationsOf(context);
    if (!widget.enabled || reduced) {
      _eyes.stop();
      if (!_complete) {
        _complete = _revealing = true;
        _clock.stop();
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) widget.onComplete?.call();
        });
      }
      return;
    }
    if (!_foreground || !TickerMode.of(context)) {
      _clock.stop();
      _eyes.stop();
      return;
    }
    if (!_complete && !_eyes.isAnimating) _eyes.repeat();
    if (!_complete && !_clock.isAnimating && _clock.value > 0) {
      _clock.forward();
      return;
    }
    if (!_complete && !_clock.isAnimating && !_scheduled) {
      _scheduled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _scheduled = false;
        if (mounted && !_complete && _foreground) _clock.forward();
      });
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(PremiumSplash old) {
    super.didUpdateWidget(old);
    _sync();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    _sync();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _clock.dispose();
    _eyes.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => PremiumOpeningScope(
    blink: _eyes,
    covered: !_complete,
    child: Stack(
      fit: StackFit.expand,
      children: [
        RepaintBoundary(
          child: TickerMode(
            enabled: _revealing,
            child: ExcludeSemantics(
              excluding: !_revealing,
              child: widget.child,
            ),
          ),
        ),
        if (!_complete)
          Positioned.fill(
            key: const ValueKey('premium-splash-overlay'),
            child: AnnotatedRegion<SystemUiOverlayStyle>(
              value: SystemUiOverlayStyle.light.copyWith(
                statusBarColor: Colors.transparent,
                systemNavigationBarColor: Colors.transparent,
              ),
              child: AbsorbPointer(
                child: ClipPath(
                  clipper: PremiumOpeningClipper(_clock),
                  child: Material(
                    color: crewflowOpeningColor,
                    child: LayoutBuilder(
                      builder: (context, box) => AnimatedBuilder(
                        animation: _clock,
                        builder: (context, _) {
                          final ms = _clock.value * 2650;
                          final move = PremiumOpeningClipper.progress(
                            _clock.value,
                          );
                          final logoMove = const Cubic(
                            .22,
                            1,
                            .36,
                            1,
                          ).transform(((ms - 1600) / 900).clamp(0.0, 1.0));
                          final headerHeight = box.maxHeight * (1 - .62 * move);
                          final top = math.max(
                            headerHeight * (.43 - .21 * move),
                            MediaQuery.viewPaddingOf(context).top + 12,
                          );
                          return Stack(
                            children: [
                              Positioned(
                                left: 0,
                                right: 0,
                                top: top,
                                child: PremiumIdentity(
                                  blink: _eyes,
                                  logoSize: 104 * (1 - .44 * logoMove),
                                  logoOffset: -12 * logoMove,
                                  nameOffset: 112 - 52 * logoMove,
                                  construction: ms,
                                  nameOpacity: ((ms - 550) / 450).clamp(
                                    0.0,
                                    1.0,
                                  ),
                                ),
                              ),
                            ],
                          );
                        },
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
      ],
    ),
  );
}

class PremiumOpeningClipper extends CustomClipper<Path> {
  PremiumOpeningClipper(this.clock) : super(reclip: clock);
  final Animation<double> clock;
  static double progress(double t) => const Cubic(
    .22,
    1,
    .36,
    1,
  ).transform(((t * 2650 - 1600) / 1050).clamp(0.0, 1.0));
  @override
  Path getClip(Size size) {
    final p = progress(clock.value);
    return Path()..addRRect(
      RRect.fromRectAndCorners(
        Rect.fromLTWH(0, 0, size.width, size.height * (1 - .62 * p)),
        bottomLeft: Radius.circular(42 * p),
        bottomRight: Radius.circular(42 * p),
      ),
    );
  }

  @override
  bool shouldReclip(PremiumOpeningClipper old) => old.clock != clock;
}

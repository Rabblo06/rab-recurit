import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const crewflowOpeningColor = Color(0xFF141413);
const premiumBrandStyle = TextStyle(
  fontFamily: 'CrewflowArial',
  fontSize: 28,
  height: 32 / 28,
  fontWeight: FontWeight.w500,
  letterSpacing: -.7,
  color: Color(0xFFF2EEE5),
);

/// Shared clock avoids restarting the eyes when the moving mark reaches login.
class PremiumOpeningScope extends InheritedWidget {
  const PremiumOpeningScope({
    super.key,
    required this.blink,
    required this.covered,
    required super.child,
  });
  final Animation<double> blink;
  final bool covered;
  static PremiumOpeningScope? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<PremiumOpeningScope>();
  @override
  bool updateShouldNotify(PremiumOpeningScope old) =>
      old.covered != covered || old.blink != blink;
}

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

/// One geometry for the moving logo and its final header position.
class PremiumIdentity extends StatelessWidget {
  const PremiumIdentity({
    super.key,
    required this.blink,
    this.logoSize = 58.24,
    this.logoOffset = -12,
    this.nameOffset = 60,
    this.construction = 1000,
    this.nameOpacity = 1,
    this.reduced = false,
  });
  final Animation<double> blink;
  final double logoSize, logoOffset, nameOffset, construction, nameOpacity;
  final bool reduced;
  @override
  Widget build(BuildContext context) => SizedBox(
    height: 144,
    child: Stack(
      clipBehavior: Clip.none,
      children: [
        Positioned(
          top: logoOffset,
          left: 0,
          right: 0,
          child: Center(
            child: RepaintBoundary(
              child: SizedBox(
                width: logoSize,
                height: logoSize,
                child: CustomPaint(
                  painter: LivingCfPainter(
                    blink,
                    construction: construction,
                    reduced: reduced,
                  ),
                ),
              ),
            ),
          ),
        ),
        Positioned(
          top: nameOffset,
          left: 0,
          right: 0,
          child: Opacity(
            opacity: nameOpacity,
            child: const Text(
              'Crewflow',
              textAlign: TextAlign.center,
              textScaler: TextScaler.noScaling,
              style: premiumBrandStyle,
            ),
          ),
        ),
      ],
    ),
  );
}

class LivingCfPainter extends CustomPainter {
  LivingCfPainter(this.motion, {this.construction = 1000, this.reduced = false})
    : super(repaint: motion);
  final Animation<double> motion;
  final double construction;
  final bool reduced;
  static double eyeHeight(double t) {
    if (t < .25 || t >= .39) return 20;
    if (t < .29) return 20 - 18 * ((t - .25) / .04);
    if (t <= .33) return 2;
    return 2 + 18 * ((t - .33) / .06);
  }

  @override
  void paint(Canvas canvas, Size size) => PremiumCharacterPainter(
    blink: reduced ? 1 : eyeHeight(motion.value) / 20,
    construction: reduced ? 1000 : construction,
  ).paint(canvas, size);
  @override
  bool shouldRepaint(LivingCfPainter old) =>
      old.construction != construction ||
      old.reduced != reduced ||
      old.motion != motion;
}

/// Exact paths/colours from supplied crewflow-eyes.svg (256-unit viewBox).
/// Flutter draws the blink explicitly; SVG SMIL is not used.
class PremiumCharacterPainter extends CustomPainter {
  const PremiumCharacterPainter({this.blink = 1, this.construction = 1000});
  final double blink, construction;
  static final _outer = Path()
    ..moveTo(204, 52)
    ..lineTo(112, 52)
    ..cubicTo(74, 52, 48, 80, 48, 128)
    ..cubicTo(48, 176, 74, 204, 112, 204)
    ..lineTo(128, 204);
  static final _metric = _outer.computeMetrics().first;
  static final _inner = Path()
    ..moveTo(116, 96)
    ..lineTo(212, 96)
    ..lineTo(192, 132)
    ..lineTo(152, 132)
    ..lineTo(152, 160)
    ..lineTo(116, 160)
    ..close();
  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / 256, size.height / 256);
    final c = const Cubic(
      .22,
      1,
      .36,
      1,
    ).transform((construction / 850).clamp(0.0, 1.0));
    canvas.drawPath(
      _metric.extractPath(0, _metric.length * c),
      Paint()
        ..color = const Color(0xFFF2EEE5)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 40
        ..strokeCap = StrokeCap.butt
        ..strokeJoin = StrokeJoin.round,
    );
    final f = const Cubic(
      .22,
      1,
      .36,
      1,
    ).transform(((construction - 300) / 650).clamp(0.0, 1.0));
    canvas.save();
    canvas.translate(20 * (1 - f), -8 * (1 - f));
    canvas.drawPath(
      _inner,
      Paint()..color = const Color(0xFFD9CDB9).withValues(alpha: f),
    );
    canvas.restore();
    final height = 20 * blink;
    for (final x in [142.0, 178.0]) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromLTWH(x, 52 - height / 2, 12, height),
          const Radius.circular(6),
        ),
        Paint()..color = const Color(0xFF14140F),
      );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(PremiumCharacterPainter old) =>
      old.blink != blink || old.construction != construction;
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

import 'package:flutter/material.dart';

// The Crewflow identity (CF mark, wordmark, opening colour and the shared
// blink clock) used by both the opening splash (features/welcome) and the
// login header (features/auth_flow). It lives in core so neither feature
// imports the other.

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

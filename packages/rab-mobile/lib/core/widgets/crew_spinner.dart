import 'dart:math' as math;
import 'package:flutter/material.dart';

/// Dashcn Spinner visual specification: 270-degree round arc, 900ms rotation.
/// Reference: https://github.com/mibrar-dev/dashcn (MIT).
/// Uses Crewflow's theme and Flutter's existing refresh state machine.
class CrewSpinner extends StatefulWidget {
  const CrewSpinner({
    super.key,
    this.size = 24,
    this.strokeWidth,
    this.color,
    this.semanticsLabel = 'Loading',
  });
  final double size;
  final double? strokeWidth;
  final Color? color;
  final String semanticsLabel;

  @override
  State<CrewSpinner> createState() => _CrewSpinnerState();
}

class _CrewSpinnerState extends State<CrewSpinner>
    with SingleTickerProviderStateMixin {
  late final _rotation = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context) || !TickerMode.of(context)) {
      _rotation.stop();
      _rotation.value = 0;
    } else if (!_rotation.isAnimating) {
      _rotation.repeat();
    }
  }

  @override
  void dispose() {
    _rotation.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Semantics(
    label: widget.semanticsLabel,
    child: SizedBox.square(
      dimension: widget.size,
      child: RepaintBoundary(
        child: RotationTransition(
          turns: _rotation,
          child: CustomPaint(
            painter: _Arc(
              widget.color ?? Theme.of(context).colorScheme.onSurface,
              widget.strokeWidth ?? widget.size / 12,
            ),
          ),
        ),
      ),
    ),
  );
}

class _Arc extends CustomPainter {
  const _Arc(this.color, this.width);
  final Color color;
  final double width;
  @override
  void paint(Canvas canvas, Size size) {
    final diameter = math.min(size.width, size.height);
    final bounds = Rect.fromCenter(
      center: size.center(Offset.zero),
      width: diameter - width,
      height: diameter - width,
    );
    canvas.drawArc(
      bounds,
      -math.pi / 2,
      math.pi * 1.5,
      false,
      Paint()
        ..color = color
        ..style = PaintingStyle.stroke
        ..strokeWidth = width
        ..strokeCap = StrokeCap.round,
    );
  }

  @override
  bool shouldRepaint(_Arc oldDelegate) =>
      color != oldDelegate.color || width != oldDelegate.width;
}

/// Keeps Material's gesture arbitration, duplicate-refresh lock and completion
/// lifecycle, without displaying a floating refresh indicator.
class CrewRefreshIndicator extends StatelessWidget {
  const CrewRefreshIndicator({
    super.key,
    required this.child,
    required this.onRefresh,
    this.edgeOffset = 0,
    this.color,
  });
  final Widget child;
  final RefreshCallback onRefresh;
  // Retained for existing callers; silent refresh has no overlay to position.
  final double edgeOffset;
  final Color? color;

  @override
  Widget build(BuildContext context) =>
      RefreshIndicator.noSpinner(onRefresh: onRefresh, child: child);
}

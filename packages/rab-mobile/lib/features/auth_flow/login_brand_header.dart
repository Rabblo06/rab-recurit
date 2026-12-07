import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../../core/widgets/crewflow_identity.dart';

class LoginBrandHeader extends StatefulWidget {
  const LoginBrandHeader({super.key});
  @override
  State<LoginBrandHeader> createState() => _LoginBrandHeaderState();
}

class _LoginBrandHeaderState extends State<LoginBrandHeader>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  late final _motion = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2400),
  );
  bool _foreground = true, _adopted = false;
  void _sync() {
    final opening = PremiumOpeningScope.of(context);
    if (opening != null && !opening.covered && !_adopted) {
      _motion.value = opening.blink.value;
      _adopted = true;
    }
    if (_foreground &&
        TickerMode.of(context) &&
        !MediaQuery.disableAnimationsOf(context) &&
        !(opening?.covered ?? false)) {
      if (!_motion.isAnimating) _motion.repeat();
    } else {
      _motion.stop();
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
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
    _motion.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final opening = PremiumOpeningScope.of(context);
    return ExcludeSemantics(
      child: RepaintBoundary(
        child: ColoredBox(
          color: crewflowOpeningColor,
          child: LayoutBuilder(
            builder: (context, box) => Stack(
              children: [
                if (!(opening?.covered ?? false))
                  Positioned(
                    left: 0,
                    right: 0,
                    top: math.max(
                      box.maxHeight * .22,
                      MediaQuery.viewPaddingOf(context).top + 12,
                    ),
                    child: Transform.scale(
                      alignment: Alignment.topCenter,
                      scale:
                          ((box.maxHeight -
                                      math.max(
                                        box.maxHeight * .22,
                                        MediaQuery.viewPaddingOf(context).top +
                                            12,
                                      ) -
                                      4) /
                                  92)
                              .clamp(.35, 1.0),
                      child: PremiumIdentity(
                        blink: _motion,
                        reduced: MediaQuery.disableAnimationsOf(context),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

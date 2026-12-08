import 'dart:ui';
import 'package:flutter/material.dart';
import '../core/motion/shift_motion.dart';
import '../core/theme/schedule_tokens.dart';

/// One stable pill, shared by the existing role-specific tab shells.
class MovingTabBar extends StatelessWidget {
  const MovingTabBar({
    super.key,
    required this.index,
    required this.onSelected,
    this.scheduleStyle = true,
    this.tabLabels,
    this.homeTreatment = false,
  });
  final bool scheduleStyle, homeTreatment;
  final List<String>? tabLabels;
  final int index;
  final ValueChanged<int> onSelected;
  static const height = 64.0;
  static const systemGap = 8.0;
  static const contentGap = 8.0;

  /// The system inset is owned here once. viewPadding stays stable with IME.
  static double androidBottomOffset(BuildContext context) =>
      MediaQuery.viewPaddingOf(context).bottom + systemGap;
  static double androidOccupiedHeight(BuildContext context) =>
      height + androidBottomOffset(context);

  static const labels = ['Home', 'Calendar', 'History', 'Profile'];
  static const icons = [
    Icons.work_outline_rounded,
    Icons.calendar_today_outlined,
    Icons.description_outlined,
    Icons.person_outline,
  ];

  @override
  Widget build(BuildContext context) {
    final dark = HomeAppearance.dark(context);
    final ios = Theme.of(context).platform == TargetPlatform.iOS;
    final duration = ShiftMotion.reduced(context)
        ? Duration.zero
        : const Duration(milliseconds: 300);
    final ink = dark ? const Color(0xFFAAA5B4) : const Color(0xFF777580);
    final background = dark ? const Color(0xFF2A2830) : const Color(0xFFFAFAFC);
    final radius = BorderRadius.circular(32);
    final bar = Container(
      key: const ValueKey('navigation-shell'),
      height: height,
      decoration: BoxDecoration(
        borderRadius: radius,
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? .2 : .09),
            blurRadius: 24,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: radius,
        child: BackdropFilter(
          enabled: ios && !MediaQuery.highContrastOf(context),
          filter: ImageFilter.blur(sigmaX: 22, sigmaY: 22),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: background.withValues(
                alpha: ios && !MediaQuery.highContrastOf(context) ? .72 : 1,
              ),
              borderRadius: radius,
              border: Border.all(
                color: ios
                    ? Colors.white.withValues(alpha: dark ? .18 : .82)
                    : HomeAppearance.edge(context),
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final cell = constraints.maxWidth / 4;
                  return Stack(
                    children: [
                      AnimatedPositioned(
                        duration: duration,
                        curve: Curves.easeOutCubic,
                        left: cell * index + (cell - 44) / 2,
                        top: 2,
                        width: 44,
                        height: 44,
                        child: DecoratedBox(
                          key: const ValueKey('moving-tab-pill'),
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: dark && ios
                                ? const Color(0xFF55475F)
                                : const Color(0xFF17161A),
                          ),
                        ),
                      ),
                      Row(
                        children: [
                          for (var i = 0; i < 4; i++)
                            Expanded(
                              child: Semantics(
                                key: ValueKey('navigation-item-$i'),
                                selected: index == i,
                                button: true,
                                label: (tabLabels ?? labels)[i],
                                child: Tooltip(
                                  message: (tabLabels ?? labels)[i],
                                  child: Material(
                                    color: Colors.transparent,
                                    child: InkWell(
                                      onTap: () => onSelected(i),
                                      borderRadius: BorderRadius.circular(24),
                                      child: SizedBox(
                                        height: 48,
                                        child: Center(
                                          child: ExcludeSemantics(
                                            child:
                                                TweenAnimationBuilder<Color?>(
                                                  duration: duration,
                                                  tween: ColorTween(
                                                    end: index == i
                                                        ? Colors.white
                                                        : ink,
                                                  ),
                                                  builder:
                                                      (
                                                        context,
                                                        color,
                                                        _,
                                                      ) => Icon(
                                                        !scheduleStyle && i == 0
                                                            ? Icons
                                                                  .home_outlined
                                                            : icons[i],
                                                        size: 22,
                                                        color: color,
                                                      ),
                                                ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ],
                  );
                },
              ),
            ),
          ),
        ),
      ),
    );
    final centered = Center(
      heightFactor: 1,
      child: SizedBox(
        width: (MediaQuery.sizeOf(context).width - (ios ? 92 : 64)).clamp(
          208.0,
          ios ? 300.0 : 252.0,
        ),
        child: bar,
      ),
    );
    if (Theme.of(context).platform == TargetPlatform.android) {
      return Padding(
        padding: EdgeInsets.only(bottom: androidBottomOffset(context)),
        child: centered,
      );
    }
    return SafeArea(
      top: false,
      minimum: const EdgeInsets.only(bottom: 8),
      child: centered,
    );
  }
}

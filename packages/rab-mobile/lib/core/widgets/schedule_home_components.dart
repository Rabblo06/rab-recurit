import 'package:flutter/material.dart';
import '../motion/shift_motion.dart';
import '../theme/schedule_tokens.dart';

class SchedulePanel extends StatelessWidget {
  const SchedulePanel({
    super.key,
    required this.color,
    required this.child,
    this.onTap,
    this.padding = const EdgeInsets.all(14),
    this.homeTreatment = false,
    this.radius,
    this.elevation = 0,
  });
  final Color color;
  final bool homeTreatment;
  final double? radius;
  final double elevation;
  final Widget child;
  final VoidCallback? onTap;
  final EdgeInsetsGeometry padding;
  @override
  Widget build(BuildContext context) => Material(
    color: color,
    elevation: elevation,
    shadowColor: const Color(0x24000000),
    shape: homeTreatment
        ? RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(radius ?? 20),
            side: BorderSide(color: HomeAppearance.edge(context)),
          )
        : null,
    borderRadius: homeTreatment
        ? null
        : BorderRadius.circular(radius ?? ScheduleTokens.panelRadius),
    child: InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(ScheduleTokens.panelRadius),
      child: Padding(padding: padding, child: child),
    ),
  );
}

class ScheduleSpaceSelector extends StatelessWidget {
  const ScheduleSpaceSelector({
    super.key,
    required this.mySpace,
    required this.onChanged,
    this.onDarkHeader = false,
  });
  final bool mySpace;
  final bool onDarkHeader;
  final ValueChanged<bool> onChanged;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final duration = ShiftMotion.reduced(context)
          ? Duration.zero
          : ScheduleTokens.segmentMotion;
      return Container(
        padding: const EdgeInsets.all(3),
        height:
            (onDarkHeader ? 42 : 50) +
            (MediaQuery.textScalerOf(context).scale(14) - 14).clamp(0, 28) * 2,
        decoration: BoxDecoration(
          color: onDarkHeader
              ? const Color(0xFF242427)
              : ScheduleTokens.surface,
          borderRadius: BorderRadius.circular(40),
          border: Border.all(
            color: onDarkHeader
                ? const Color(0xFF363638)
                : ScheduleTokens.border,
          ),
        ),
        child: Stack(
          children: [
            AnimatedAlign(
              alignment: mySpace ? Alignment.centerRight : Alignment.centerLeft,
              duration: duration,
              curve: Curves.easeOutCubic,
              child: Container(
                width: (constraints.maxWidth - 8) / 2,
                decoration: BoxDecoration(
                  color: onDarkHeader
                      ? const Color(0xFFF5F4F7)
                      : ScheduleTokens.accent,
                  borderRadius: BorderRadius.circular(40),
                ),
              ),
            ),
            Row(
              children: [
                for (final space in [false, true])
                  Expanded(
                    child: Semantics(
                      selected: mySpace == space,
                      child: TextButton(
                        onPressed: () => onChanged(space),
                        style: TextButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 6),
                        ),
                        child: TweenAnimationBuilder<Color?>(
                          duration: duration,
                          tween: ColorTween(
                            end: mySpace == space
                                ? (onDarkHeader
                                      ? const Color(0xFF171719)
                                      : ScheduleTokens.surface)
                                : (onDarkHeader
                                      ? const Color(0xFFAAA9B2)
                                      : ScheduleTokens.ink),
                          ),
                          builder: (context, color, _) => Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              Icon(
                                space
                                    ? Icons.fingerprint
                                    : Icons.people_outline,
                                size: 18,
                                color: color,
                              ),
                              const SizedBox(width: 8),
                              Flexible(
                                child: Text(
                                  space
                                      ? 'My Space'
                                      : (onDarkHeader
                                            ? 'Organization'
                                            : 'organization'),
                                  style: TextStyle(fontSize: 14, color: color),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
        ),
      );
    },
  );
}

class ScheduleHeader extends StatelessWidget {
  const ScheduleHeader({
    super.key,
    required this.first,
    required this.greeting,
    required this.initials,
    required this.unread,
    required this.onNotifications,
    required this.onProfile,
  });
  final String first, greeting, initials;
  final int unread;
  final VoidCallback onNotifications, onProfile;
  @override
  Widget build(BuildContext context) => ConstrainedBox(
    constraints: const BoxConstraints(minHeight: 72),
    child: Row(
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'Good $greeting,',
                style: const TextStyle(
                  fontSize: 24,
                  height: 1.3,
                  color: ScheduleTokens.muted,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                first.isEmpty ? 'Welcome' : first,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 36,
                  height: 1.2,
                  fontWeight: FontWeight.w700,
                  color: ScheduleTokens.ink,
                ),
              ),
            ],
          ),
        ),
        DecoratedBox(
          decoration: const BoxDecoration(
            color: ScheduleTokens.surface,
            shape: BoxShape.circle,
            boxShadow: ScheduleTokens.shadows,
          ),
          child: IconButton(
            tooltip: 'Notifications',
            color: ScheduleTokens.ink,
            onPressed: onNotifications,
            icon: Badge(
              isLabelVisible: unread > 0,
              label: Text('$unread'),
              child: const Icon(Icons.notifications_outlined, size: 22),
            ),
          ),
        ),
        const SizedBox(width: 12),
        IconButton(
          tooltip: 'Profile',
          onPressed: onProfile,
          padding: EdgeInsets.zero,
          icon: CircleAvatar(
            radius: 21,
            backgroundColor: ScheduleTokens.mint,
            child: Text(
              initials.isEmpty ? '—' : initials,
              style: ScheduleTokens.body.copyWith(fontWeight: FontWeight.w600),
            ),
          ),
        ),
      ],
    ),
  );
}

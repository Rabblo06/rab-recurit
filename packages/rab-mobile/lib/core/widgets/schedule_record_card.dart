import 'package:flutter/material.dart';
import '../theme/schedule_tokens.dart';
import 'venue_photo.dart';

class ScheduleAvatarStack extends StatelessWidget {
  const ScheduleAvatarStack({super.key, required this.names});

  /// Only names supplied by the caller's authorized response belong here.
  final List<String> names;
  @override
  Widget build(BuildContext context) {
    final known = names.where((name) => name.trim().isNotEmpty).toList();
    return Semantics(
      label: known.isEmpty ? 'No team members available' : known.join(', '),
      child: ExcludeSemantics(
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final name in known.take(3))
              Align(
                widthFactor: .8,
                child: Tooltip(
                  message: name,
                  child: CircleAvatar(
                    radius: 13,
                    backgroundColor: Colors.white,
                    child: CircleAvatar(
                      radius: 11,
                      backgroundColor: ScheduleTokens.homeMint,
                      child: Text(
                        name
                            .trim()
                            .split(RegExp(r'\s+'))
                            .take(2)
                            .map((s) => s.characters.first)
                            .join()
                            .toUpperCase(),
                        style: const TextStyle(
                          fontSize: 10,
                          color: ScheduleTokens.ink,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            if (known.length > 3)
              CircleAvatar(
                radius: 13,
                backgroundColor: ScheduleTokens.ink,
                child: Text(
                  '+${known.length - 3}',
                  style: const TextStyle(fontSize: 10, color: Colors.white),
                ),
              ),
            if (known.isEmpty)
              const Icon(
                Icons.person_outline,
                size: 24,
                color: ScheduleTokens.muted,
              ),
          ],
        ),
      ),
    );
  }
}

/// Initials circle for one person (Teams rows). Only names supplied by the
/// caller's authorised response belong here.
class ScheduleInitialsAvatar extends StatelessWidget {
  const ScheduleInitialsAvatar({
    super.key,
    required this.name,
    this.size = 40,
    this.color = ScheduleTokens.homeMint,
  });
  final String name;
  final double size;
  final Color color;

  static String initials(String name) {
    final parts = name.trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty);
    final letters = parts.take(2).map((p) => p.characters.first).join();
    if (letters.isEmpty) return '?';
    // A single name still reads as two letters, as in the reference rows.
    return (parts.length == 1 && parts.first.characters.length > 1
            ? parts.first.characters.take(2).join()
            : letters)
        .toUpperCase();
  }

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(size * .3),
      ),
      child: Text(
        initials(name),
        style: TextStyle(
          fontSize: size * .34,
          fontWeight: FontWeight.w600,
          color: ScheduleTokens.ink,
        ),
      ),
    ),
  );
}

class ScheduleRoundArrow extends StatelessWidget {
  const ScheduleRoundArrow({
    super.key,
    required this.label,
    required this.onPressed,
    this.elevated = false,
  });
  final String label;
  final VoidCallback? onPressed;
  final bool elevated;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    button: true,
    label: label,
    enabled: onPressed != null,
    child: ExcludeSemantics(
      child: IconButton(
        tooltip: label,
        onPressed: onPressed,
        constraints: const BoxConstraints(
          minWidth: ScheduleTokens.touchTarget,
          minHeight: ScheduleTokens.touchTarget,
        ),
        icon: Material(
          elevation: elevated ? 2 : 0,
          shadowColor: const Color(0x18000000),
          shape: const CircleBorder(),
          child: CircleAvatar(
            radius: 14,
            backgroundColor: Colors.white,
            child: Icon(
              elevated ? Icons.north_east_rounded : Icons.north_east,
              size: elevated ? 20 : 18,
              color: ScheduleTokens.ink,
            ),
          ),
        ),
      ),
    ),
  );
}

/// Shared shift/event content. It owns no provider, role rule or navigation.
class ScheduleRecordCard extends StatelessWidget {
  const ScheduleRecordCard({
    super.key,
    required this.title,
    this.roleLabel,
    required this.venue,
    required this.color,
    required this.metricLabel,
    required this.metricValue,
    required this.teamLabel,
    required this.names,
    this.address,
    this.scheduleLabel,
    this.onOpen,
    this.opacity = 1,
    this.lifted = false,
    this.openLabel,
    this.homeTreatment = false,
    this.homeDetails = false,
    this.showVenueIcon = true,
    this.largeSummary = false,
    this.metricIcon,
    this.venuePhotoFileId,
    this.dateLabel,
    this.timeLabel,
  });
  final String? roleLabel;
  final String title, venue, metricLabel, metricValue, teamLabel;
  final String? address;
  final String? scheduleLabel;
  final List<String> names;
  final Color color;
  final VoidCallback? onOpen;
  final double opacity;
  final bool lifted;
  final bool homeTreatment;
  final bool homeDetails;
  final bool showVenueIcon;
  final bool largeSummary;
  final IconData? metricIcon;
  final String? venuePhotoFileId, dateLabel, timeLabel;
  final String? openLabel;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final stackMetric =
          homeDetails &&
          constraints.maxWidth / MediaQuery.textScalerOf(context).scale(1) <
              250;
      return Container(
        decoration: BoxDecoration(
          color: color,
          borderRadius: BorderRadius.circular(ScheduleTokens.cardRadius),
          boxShadow: lifted ? ScheduleTokens.homeShadows : null,
        ),
        child: Material(
          color: color,
          clipBehavior: Clip.antiAlias,
          borderRadius: BorderRadius.circular(ScheduleTokens.cardRadius),
          child: InkWell(
            onTap: onOpen,
            borderRadius: BorderRadius.circular(ScheduleTokens.cardRadius),
            child: Padding(
              padding: homeDetails
                  ? const EdgeInsets.fromLTRB(16, 8, 12, 12)
                  : const EdgeInsets.fromLTRB(16, 4, 12, 12),
              child: DefaultTextStyle.merge(
                style: homeDetails
                    ? const TextStyle(
                        fontFamily: 'CrewflowArial',
                        letterSpacing: 0,
                        height: 1.3,
                      )
                    : const TextStyle(),
                child: Opacity(
                  opacity: opacity,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          if (homeDetails && showVenueIcon) ...[
                            VenuePhoto(
                              fileId: venuePhotoFileId,
                              size: 28,
                              circle: true,
                              placeholderColor: Colors.white,
                              iconSize: 17,
                            ),
                            const SizedBox(width: 7),
                          ],
                          Expanded(
                            child: Text(
                              title,
                              maxLines: homeDetails ? null : 2,
                              overflow: homeDetails
                                  ? TextOverflow.visible
                                  : TextOverflow.ellipsis,
                              style: ScheduleTokens.heading
                                  .copyWith(
                                    color: homeTreatment
                                        ? HomeAppearance.ink(context)
                                        : ScheduleTokens.ink,
                                  )
                                  .copyWith(
                                    fontSize: largeSummary
                                        ? 18
                                        : homeDetails
                                        ? 16
                                        : 19,
                                    height: homeDetails ? 1.2 : null,
                                    fontWeight: homeDetails
                                        ? FontWeight.w700
                                        : FontWeight.w600,
                                  ),
                            ),
                          ),
                          ScheduleRoundArrow(
                            label: openLabel ?? 'Open $title at $venue',
                            elevated: homeDetails,
                            onPressed: onOpen,
                          ),
                        ],
                      ),
                      if (roleLabel != null)
                        Text(roleLabel!, style: ScheduleTokens.label),
                      Flex(
                        direction: stackMetric
                            ? Axis.vertical
                            : Axis.horizontal,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Flexible(
                            flex: stackMetric ? 0 : 3,
                            fit: stackMetric ? FlexFit.loose : FlexFit.tight,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  venue,
                                  maxLines: homeDetails ? null : 2,
                                  overflow: homeDetails
                                      ? TextOverflow.visible
                                      : TextOverflow.ellipsis,
                                  style: ScheduleTokens.body
                                      .copyWith(
                                        color: homeTreatment
                                            ? HomeAppearance.ink(context)
                                            : ScheduleTokens.ink,
                                      )
                                      .copyWith(
                                        fontWeight: FontWeight.w600,
                                        fontSize: largeSummary
                                            ? 14
                                            : homeDetails
                                            ? 12
                                            : 15,
                                      ),
                                ),
                                if (address?.trim().isNotEmpty == true)
                                  Text(
                                    address!,
                                    maxLines: homeDetails ? null : 2,
                                    overflow: homeDetails
                                        ? TextOverflow.visible
                                        : TextOverflow.ellipsis,
                                    style: ScheduleTokens.label
                                        .copyWith(
                                          color: homeTreatment
                                              ? HomeAppearance.muted(context)
                                              : ScheduleTokens.muted,
                                        )
                                        .copyWith(
                                          fontSize: largeSummary
                                              ? 12
                                              : homeDetails
                                              ? 10
                                              : 13,
                                        ),
                                  ),
                              ],
                            ),
                          ),
                          SizedBox(
                            width: stackMetric ? 0 : 10,
                            height: stackMetric ? 6 : 0,
                          ),
                          Flexible(
                            flex: stackMetric ? 0 : 1,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  metricLabel,
                                  style: ScheduleTokens.label
                                      .copyWith(
                                        color: homeTreatment
                                            ? HomeAppearance.muted(context)
                                            : ScheduleTokens.muted,
                                      )
                                      .copyWith(
                                        fontSize: largeSummary
                                            ? 11
                                            : homeDetails
                                            ? 10
                                            : 12,
                                      ),
                                ),
                                Row(
                                  children: [
                                    if (metricIcon != null) ...[
                                      Icon(
                                        metricIcon,
                                        size: 14,
                                        color: ScheduleTokens.ink,
                                      ),
                                      const SizedBox(width: 3),
                                    ],
                                    Flexible(
                                      child: Text(
                                        metricValue,
                                        style: ScheduleTokens.body
                                            .copyWith(
                                              color: homeTreatment
                                                  ? HomeAppearance.ink(context)
                                                  : ScheduleTokens.ink,
                                            )
                                            .copyWith(
                                              fontSize: largeSummary
                                                  ? 12
                                                  : homeDetails
                                                  ? 11
                                                  : 14,
                                            ),
                                      ),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      if (homeDetails && dateLabel != null && timeLabel != null)
                        Wrap(
                          spacing: 10,
                          runSpacing: 2,
                          children: [
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Icon(
                                  Icons.calendar_today_outlined,
                                  size: 13,
                                  color: ScheduleTokens.muted,
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    dateLabel!,
                                    style: ScheduleTokens.label.copyWith(
                                      fontSize: largeSummary ? 13 : 11,
                                      color: ScheduleTokens.muted,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Icon(
                                  Icons.access_time,
                                  size: 13,
                                  color: ScheduleTokens.muted,
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    timeLabel!,
                                    style: ScheduleTokens.label.copyWith(
                                      fontSize: largeSummary ? 13 : 11,
                                      color: ScheduleTokens.muted,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ],
                        )
                      else if (scheduleLabel != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Text(
                            scheduleLabel!,
                            style: ScheduleTokens.label.copyWith(
                              color: homeTreatment
                                  ? HomeAppearance.muted(context)
                                  : ScheduleTokens.muted,
                            ),
                          ),
                        ),
                      SizedBox(height: homeDetails ? 2 : 8),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              teamLabel,
                              style: ScheduleTokens.label.copyWith(
                                fontSize: largeSummary
                                    ? 13
                                    : homeDetails
                                    ? 11
                                    : 13,
                                color: homeTreatment
                                    ? HomeAppearance.muted(context)
                                    : ScheduleTokens.muted,
                              ),
                            ),
                          ),
                          ScheduleAvatarStack(names: names),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
}

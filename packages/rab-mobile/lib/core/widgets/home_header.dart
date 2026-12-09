import 'package:flutter/material.dart';
import '../theme/schedule_tokens.dart';
import 'schedule_home_components.dart';

/// Shared presentation only; each role retains its existing actions and data.
class HomeHeader extends StatelessWidget {
  const HomeHeader({
    super.key,
    required this.first,
    required this.greeting,
    required this.initials,
    required this.unread,
    required this.mySpace,
    required this.onProfile,
    required this.onNotifications,
    required this.onSpaceChanged,
    required this.collapse,
  });
  final String first, greeting, initials;
  final int unread;
  final bool mySpace;
  final VoidCallback onProfile, onNotifications;
  final ValueChanged<bool> onSpaceChanged;
  final double collapse;
  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final heading = '${greeting[0].toUpperCase()}${greeting.substring(1)}!';
    return Container(
      key: const ValueKey('staff-home-header'),
      height:
          HomeAppearance.headerHeight(media) -
          collapse *
              (HomeAppearance.profileHeight(media) +
                  24 +
                  media.textScaler.scale(4) * 1.26),
      padding: EdgeInsets.fromLTRB(
        22,
        media.viewPadding.top + HomeAppearance.headerTopGap(media),
        22,
        HomeAppearance.headerBottomGap(media) - 4 * collapse,
      ),
      decoration: BoxDecoration(
        color: HomeAppearance.header(context),
        borderRadius: const BorderRadius.vertical(bottom: Radius.circular(29)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ClipRect(
            child: Align(
              heightFactor: 1 - collapse,
              child: Opacity(
                opacity: 1 - collapse,
                child: Transform.translate(
                  offset: Offset(0, -12 * collapse),
                  child: IgnorePointer(
                    ignoring: collapse > 0,
                    child: ExcludeSemantics(
                      excluding: collapse > 0,
                      child: SizedBox(
                        height: HomeAppearance.profileHeight(media),
                        child: Row(
                          children: [
                            Material(
                              color: const Color(0xFF242427),
                              borderRadius: BorderRadius.circular(40),
                              child: InkWell(
                                onTap: onProfile,
                                borderRadius: BorderRadius.circular(40),
                                child: Padding(
                                  padding: const EdgeInsets.fromLTRB(
                                    7,
                                    6,
                                    16,
                                    6,
                                  ),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      CircleAvatar(
                                        radius: 21,
                                        backgroundColor: const Color(
                                          0xFFEDEDEF,
                                        ),
                                        child: Text(
                                          initials.isEmpty ? '?' : initials,
                                          style: const TextStyle(
                                            fontSize: 12,
                                            color: Colors.black,
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: 10),
                                      ConstrainedBox(
                                        constraints: BoxConstraints(
                                          maxWidth: media.size.width * .34,
                                        ),
                                        child: Column(
                                          mainAxisSize: MainAxisSize.min,
                                          crossAxisAlignment:
                                              CrossAxisAlignment.start,
                                          children: [
                                            Text(
                                              'Hi',
                                              style: TextStyle(
                                                fontSize: 11,
                                                color: Color(0xFFAAA9B2),
                                              ),
                                            ),
                                            Text(
                                              first.isEmpty ? 'Welcome' : first,
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: const TextStyle(
                                                fontSize: 14,
                                                color: Colors.white,
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                            const Spacer(),
                            IconButton.outlined(
                              tooltip: 'Notifications',
                              onPressed: onNotifications,
                              style: IconButton.styleFrom(
                                foregroundColor: Colors.white,
                                side: const BorderSide(
                                  color: Color(0xFF363638),
                                ),
                              ),
                              icon: Badge(
                                isLabelVisible: unread > 0,
                                label: Text('$unread'),
                                child: const Icon(Icons.notifications_outlined),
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
          ),
          SizedBox(
            height: HomeAppearance.headerProfileGap(media) * (1 - collapse),
          ),
          Text(
            heading,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 34 - 4 * collapse,
              height: 1.26,
              fontWeight: FontWeight.w600,
              letterSpacing: -1,
              color: Colors.white,
            ),
          ),
          SizedBox(height: HomeAppearance.headerHeadingGap(media)),
          ScheduleSpaceSelector(
            mySpace: mySpace,
            onDarkHeader: true,
            onChanged: onSpaceChanged,
          ),
        ],
      ),
    );
  }
}

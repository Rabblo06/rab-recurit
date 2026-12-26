import '../../core/widgets/crew_spinner.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';

import '../../core/models/notification_item.dart';
import '../../core/theme/tokens.dart';
import 'notifications_provider.dart';

// AniUI text/separator/badge styling adapted to Flutter.
// Reference: https://www.aniui.dev/r/{text,separator,badge}.json (MIT).

/// Where a notification leads, or null when it only marks read. Notifications
/// carry no entity ids, so a target is a screen within the caller's own
/// (server-scoped) lists, chosen by type.
typedef NotificationTarget =
    VoidCallback? Function(BuildContext context, NotificationItem item);

class NotificationsScreen extends StatefulWidget {
  const NotificationsScreen({super.key, this.targetFor});

  /// Optional per-type destination (the Venue Manager shell passes one).
  final NotificationTarget? targetFor;

  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  @override
  void initState() {
    super.initState();
    // Deferred to after the first frame — this `initState` can run while an
    // unrelated ancestor (e.g. a Provider scope) is still mid-build; calling
    // `load()`'s synchronous first `notifyListeners()` at that point throws
    // "setState() called during build".
    WidgetsBinding.instance.addPostFrameCallback((_) {
      // Owner M2: an inbox loaded under 10 s ago is shown as it is.
      if (mounted) {
        context.read<NotificationsProvider>().load(reuseRecent: true);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final text = context.text;
    final provider = context.watch<NotificationsProvider>();

    return Scaffold(
      backgroundColor: colors.bgSurface,
      appBar: AppBar(
        title: Text(
          'Notifications',
          style: TextStyle(
            fontSize: 24,
            height: 1.2,
            fontWeight: FontWeight.w600,
            letterSpacing: -.5,
            color: colors.textPrimary,
          ),
        ),
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(1),
          child: Divider(height: 1, thickness: 1, color: colors.border),
        ),
        backgroundColor: colors.bgSurface,
        surfaceTintColor: Colors.transparent,
        actions: [
          if (provider.unreadCount > 0)
            TextButton(
              onPressed: provider.markAllRead,
              child: const Text('Mark all read'),
            ),
        ],
      ),
      body: SafeArea(
        child: CrewRefreshIndicator(
          color: colors.accent,
          onRefresh: provider.load,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(AppSpace.s5),
            children: [
              // First load: nothing to show yet, so say it is loading (a
              // refresh keeps the list on screen instead).
              if (provider.isLoading && provider.notifications.isEmpty)
                const Padding(
                  key: ValueKey('notifications-loading'),
                  padding: EdgeInsets.only(top: AppSpace.s8),
                  child: Center(
                    child: CrewSpinner(semanticsLabel: 'Loading notifications'),
                  ),
                ),
              if (!provider.isLoading && provider.notifications.isEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: AppSpace.s8),
                  child: Text(
                    'No notifications yet.',
                    textAlign: TextAlign.center,
                    style: text.bodyMobile.copyWith(
                      color: colors.textSecondary,
                    ),
                  ),
                ),
              ...provider.notifications.map((n) {
                final open = widget.targetFor?.call(context, n);
                return _NotificationTile(
                  notification: n,
                  onTap: open == null && !n.isUnread
                      ? null
                      : () {
                          if (n.isUnread) provider.markRead(n.id);
                          open?.call();
                        },
                );
              }),
            ],
          ),
        ),
      ),
    );
  }
}

class _NotificationTile extends StatelessWidget {
  const _NotificationTile({required this.notification, this.onTap});

  final NotificationItem notification;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final dark = Theme.of(context).brightness == Brightness.dark;
    final words = notification.title
        .trim()
        .split(RegExp(r'\s+'))
        .where((w) => w.isNotEmpty);
    // Notifications have no sender identity: use the real title's initials.
    final initials = words
        .take(2)
        .map((w) => w.characters.first)
        .join()
        .toUpperCase();
    final radius = BorderRadius.circular(16);
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Semantics(
        label:
            '${notification.isUnread ? 'Unread' : 'Read'}, ${DateFormat('d MMM, HH:mm').format(notification.createdAt)}',
        child: Container(
          decoration: BoxDecoration(
            borderRadius: radius,
            boxShadow: [
              BoxShadow(
                color: Colors.black.withValues(alpha: dark ? .16 : .08),
                blurRadius: 4,
                offset: const Offset(0, 2),
              ),
            ],
          ),
          child: Material(
            color: colors.bgSurface,
            shape: RoundedRectangleBorder(
              borderRadius: radius,
              side: BorderSide(
                color: dark ? colors.border : const Color(0xFFE2E2E2),
              ),
            ),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: onTap,
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 84),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 20,
                    vertical: 18,
                  ),
                  child: Row(
                    children: [
                      ExcludeSemantics(
                        child: CircleAvatar(
                          radius: 16,
                          backgroundColor: dark
                              ? colors.bgApp
                              : const Color(0xFFF5F5F5),
                          child: Text(
                            initials.isEmpty ? 'N' : initials,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: colors.textPrimary,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              notification.title,
                              style: TextStyle(
                                fontSize: 14,
                                height: 1.3,
                                fontWeight: notification.isUnread
                                    ? FontWeight.w600
                                    : FontWeight.w500,
                                color: colors.textPrimary,
                              ),
                            ),
                            const SizedBox(height: 4),
                            Text(
                              notification.message,
                              style: TextStyle(
                                fontSize: 14,
                                height: 1.45,
                                color: colors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (notification.isUnread) ...[
                        const SizedBox(width: 12),
                        ExcludeSemantics(
                          child: Container(
                            constraints: const BoxConstraints(
                              minWidth: 20,
                              minHeight: 20,
                            ),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 2,
                            ),
                            decoration: BoxDecoration(
                              color: dark
                                  ? colors.textPrimary
                                  : const Color(0xFF191919),
                              borderRadius: BorderRadius.circular(20),
                            ),
                            child: Text(
                              '1',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                                height: 1.4,
                                color: dark ? colors.bgSurface : Colors.white,
                              ),
                            ),
                          ),
                        ),
                      ],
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
}

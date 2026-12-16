import 'package:flutter/services.dart';
import '../../core/widgets/venue_photo.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../../core/auth/auth_provider.dart';
import '../../core/models/current_user.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/widgets/schedule_nav_header.dart';
import '../../navigation/app_shell.dart';
import '../notifications/notifications_provider.dart';
import '../notifications/notifications_screen.dart';
import '../../core/offline_sync/logout_guard.dart';
import '../../core/offline_sync/offline_sync_controller.dart';
import '../../core/offline_sync/saved_actions_screen.dart';
import '../payslips/payslips_screen.dart';
import 'security_screen.dart';

/// Only entries with a real destination are listed. Availability editing and
/// help/support have no staff-app screen yet, so they are not shown here.
class ProfileScreen extends StatefulWidget {
  const ProfileScreen({super.key, this.onHistory});
  final VoidCallback? onHistory;
  @override
  State<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends State<ProfileScreen> {
  String? _photoUser;
  Future<String?>? _photo;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final auth = context.read<AuthProvider>();
    if (auth.user?.presentation == AppPresentation.staff &&
        _photoUser != auth.user?.id) {
      _photoUser = auth.user?.id;
      _photo = auth.api
          .get('/profile')
          .then<String?>(
            (data) => (data as Map<String, dynamic>)['avatarKey'] as String?,
          )
          .catchError((Object _) => null);
    }
  }

  Future<void> _signOut() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Sign out?'),
        content: const Text(
          'You will need to sign in again to access Crewflow.',
        ),
        actions: [
          OutlinedButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: const Color(0xFFC93636),
              foregroundColor: Colors.white,
            ),
            onPressed: () => Navigator.pop(dialogContext, true),
            child: const Text('Sign out'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      // D18: blocked while punches saved on this phone are unsent (sync them or discard them explicitly first).
      await logoutWithOfflineGuard(context, context.read<AuthProvider>().logout);
    }
  }

  Widget _signOutButton() => OutlinedButton.icon(
    onPressed: _signOut,
    style: OutlinedButton.styleFrom(
      foregroundColor: HomeAppearance.ink(context),
      minimumSize: const Size(double.infinity, 48),
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
      side: BorderSide(color: HomeAppearance.edge(context)),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ),
    icon: const Icon(Icons.logout, size: 18),
    label: const Text('Sign out'),
  );

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthProvider>();
    final user = auth.user;
    final fullName = user?.fullName.trim() ?? '';
    final unread = context.watch<NotificationsProvider>().unreadCount;
    // M4: only when something is saved on this phone (offline mode is off today, so normally never).
    final offline = context.watch<OfflineSyncController?>();
    final savedCount = offline?.entries.length ?? 0;
    final showSaved = savedCount > 0 || offline?.unreadable == true;
    final first = user?.firstName.trim() ?? '';
    final last = user?.lastName.trim() ?? '';
    final initials =
        '${first.isEmpty ? '' : first.characters.first}${last.isEmpty ? '' : last.characters.first}'
            .toUpperCase();
    final account = switch (user?.presentation) {
      AppPresentation.staff => 'Staff account',
      AppPresentation.venueManager => 'Venue manager account',
      AppPresentation.manager => 'Manager account',
      _ => null,
    };
    void push(Widget page) => Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => page));

    if (user?.presentation == AppPresentation.staff ||
        user?.presentation == AppPresentation.venueManager) {
      final dark = Theme.of(context).brightness == Brightness.dark;
      final placeholder = CircleAvatar(
        radius: 36,
        backgroundColor: const Color(0xFFEEECE5),
        child: Text(
          initials.isEmpty ? 'C' : initials,
          style: const TextStyle(fontSize: 26, color: ScheduleTokens.ink),
        ),
      );
      return AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.light,
        child: Scaffold(
          backgroundColor: dark ? const Color(0xFF18181B) : Colors.white,
          body: ListView(
            padding: EdgeInsets.zero,
            children: [
              Container(
                key: const ValueKey('staff-profile-header'),
                padding: EdgeInsets.fromLTRB(
                  24,
                  MediaQuery.paddingOf(context).top + 18,
                  24,
                  28,
                ),
                decoration: const BoxDecoration(
                  color: Colors.black,
                  borderRadius: BorderRadius.vertical(
                    bottom: Radius.circular(32),
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'Profile',
                      style: TextStyle(
                        fontSize: 20,
                        color: Colors.white,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    const SizedBox(height: 24),
                    Center(
                      child: Container(
                        padding: const EdgeInsets.all(7),
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          border: Border.all(color: Colors.white24),
                        ),
                        child: FutureBuilder<String?>(
                          future: _photo,
                          builder: (context, snapshot) => VenuePhoto(
                            key: ValueKey(user?.id),
                            fileId: snapshot.data,
                            size: 72,
                            circle: true,
                            placeholder: placeholder,
                            semanticLabel: 'Profile photo',
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 16),
                    Center(
                      child: Text(
                        fullName.isEmpty ? 'Crewflow member' : fullName,
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          fontSize: 20,
                          height: 1.3,
                          fontWeight: FontWeight.w500,
                          color: Colors.white,
                        ),
                      ),
                    ),
                    const SizedBox(height: 5),
                    Center(
                      child: Text(
                        user?.email ?? '',
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          fontSize: 12,
                          height: 1.5,
                          color: Color(0xFFAAA9B0),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: EdgeInsets.fromLTRB(
                  24,
                  0,
                  24,
                  MediaQuery.viewPaddingOf(context).bottom + 110,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const _SectionLabel('Account'),
                    _Group(
                      children: [
                        _Row(
                          icon: Icons.shield_outlined,
                          label: 'Security',
                          onTap: () => Navigator.of(
                            context,
                          ).push(SecurityScreen.route()),
                        ),
                      ],
                    ),
                    const _SectionLabel('Your work'),
                    _Group(
                      children: [
                        if (user?.presentation == AppPresentation.staff)
                          _Row(
                            icon: Icons.receipt_long_outlined,
                            label: 'Payslips',
                            onTap: () => push(const PayslipsScreen()),
                          ),
                        _Row(
                          icon: Icons.history,
                          label: 'History',
                          onTap:
                              widget.onHistory ??
                              () => AppShell.of(context)?.goToTab(2),
                        ),
                        _Row(
                          icon: Icons.mail_outline,
                          label: 'Inbox',
                          trailing: unread > 0
                              ? Text(
                                  '$unread',
                                  semanticsLabel: '$unread unread',
                                  style: TextStyle(
                                    color: HomeAppearance.muted(context),
                                  ),
                                )
                              : null,
                          onTap: () => push(const NotificationsScreen()),
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    _signOutButton(),
                  ],
                ),
              ),
            ],
          ),
        ),
      );
    }

    return Scaffold(
      backgroundColor: ScheduleTokens.background,
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 4, 8, 0),
              child: ScheduleNavHeader(
                title: 'Profile',
                onBack: () => AppShell.of(context)?.goToTab(0),
              ),
            ),
            Expanded(
              child: ListView(
                padding: EdgeInsets.fromLTRB(
                  20,
                  8,
                  20,
                  MediaQuery.viewPaddingOf(context).bottom + 110,
                ),
                children: [
                  _Group(
                    children: [
                      Padding(
                        padding: const EdgeInsets.all(18),
                        child: Row(
                          children: [
                            Container(
                              width: 64,
                              height: 64,
                              alignment: Alignment.center,
                              decoration: BoxDecoration(
                                color: ScheduleTokens.mint,
                                borderRadius: BorderRadius.circular(18),
                                border: Border.all(
                                  color: const Color(0xFFCDEBDD),
                                ),
                              ),
                              child: Text(
                                initials.isEmpty ? '·' : initials,
                                style: ScheduleType.cardTitle.copyWith(
                                  fontSize: 22,
                                  color: const Color(0xFF0B6B47),
                                ),
                              ),
                            ),
                            const SizedBox(width: 16),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    fullName.isNotEmpty ? fullName : 'Loading…',
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: ScheduleType.cardTitle.copyWith(
                                      fontSize: 20,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    user?.email ?? '',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: ScheduleType.secondary,
                                  ),
                                  if (account != null) ...[
                                    const SizedBox(height: 2),
                                    Text(
                                      account,
                                      style: ScheduleType.caption.copyWith(
                                        color: ScheduleTokens.successText,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  // Payslips belong to staff only (the payslip API is
                  // staff-app scoped); Venue Managers have no Work entries.
                  if (user?.presentation == AppPresentation.staff) ...[
                    const _SectionLabel('WORK'),
                    _Group(
                      children: [
                        _Row(
                          icon: Icons.receipt_long_outlined,
                          label: 'Payslips',
                          onTap: () => push(const PayslipsScreen()),
                        ),
                        if (showSaved)
                          _Row(
                            icon: Icons.cloud_off_outlined,
                            label: 'Saved actions ($savedCount)',
                            onTap: () => Navigator.of(
                              context,
                            ).push(SavedActionsScreen.route()),
                          ),
                      ],
                    ),
                  ],
                  const _SectionLabel('ACCOUNT'),
                  _Group(
                    children: [
                      _Row(
                        icon: Icons.mail_outline,
                        label: 'Inbox',
                        trailing: unread > 0
                            ? Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 10,
                                  vertical: 3,
                                ),
                                decoration: BoxDecoration(
                                  color: ScheduleTokens.dangerSoft,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  '$unread',
                                  semanticsLabel: '$unread unread',
                                  style: ScheduleType.badge.copyWith(
                                    color: ScheduleTokens.errorText,
                                  ),
                                ),
                              )
                            : null,
                        onTap: () => push(const NotificationsScreen()),
                      ),
                      _Row(
                        icon: Icons.shield_outlined,
                        label: 'Security',
                        // Named, so the 2FA setup flow can return here.
                        onTap: () =>
                            Navigator.of(context).push(SecurityScreen.route()),
                      ),
                    ],
                  ),
                  const SizedBox(height: 24),
                  _signOutButton(),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(4, 24, 4, 10),
    child: Text(text, style: ScheduleType.overline),
  );
}

class _Group extends StatelessWidget {
  const _Group({required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Container(
    decoration: BoxDecoration(
      color: HomeAppearance.dark(context)
          ? const Color(0xFF242227)
          : Colors.white,
      borderRadius: BorderRadius.circular(12),
      border: Border.all(color: HomeAppearance.edge(context)),
    ),
    clipBehavior: Clip.antiAlias,
    child: Column(
      children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0)
            const Divider(height: 1, indent: 56, color: ScheduleTokens.border),
          children[i],
        ],
      ],
    ),
  );
}

class _Row extends StatelessWidget {
  const _Row({
    required this.icon,
    required this.label,
    required this.onTap,
    this.trailing,
  });
  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) => InkWell(
    onTap: onTap,
    child: ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 52),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
        child: Row(
          children: [
            Icon(icon, size: 20, color: HomeAppearance.ink(context)),
            const SizedBox(width: 16),
            Expanded(
              child: Text(
                label,
                style: ScheduleType.body.copyWith(
                  fontSize: 14,
                  color: HomeAppearance.ink(context),
                ),
              ),
            ),
            ?trailing,
            const SizedBox(width: 6),
            const Icon(Icons.chevron_right, color: ScheduleTokens.muted),
          ],
        ),
      ),
    ),
  );
}

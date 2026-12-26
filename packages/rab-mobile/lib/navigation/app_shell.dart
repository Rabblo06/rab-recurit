import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../core/api/api_client.dart';
import '../core/auth/auth_provider.dart';
import '../core/polling/poll_scheduler.dart';
import '../core/realtime/realtime_connection_service.dart';
import '../features/notifications/notifications_provider.dart';
import '../features/offers/offers_provider.dart';
import '../features/home/attendance_provider.dart';
import '../core/theme/schedule_tokens.dart';

import '../core/theme/tokens.dart';
import '../core/motion/shift_motion.dart';
import 'lazy_indexed_stack.dart';
import 'moving_tab_bar.dart';
import '../core/theme/calendar_tokens.dart';
import '../features/calendar/calendar_screen.dart';
import '../features/history/history_screen.dart';
import '../features/home/schedule_home_screen.dart';
import '../features/profile/profile_screen.dart';

/// Bottom-tab shell: Home / Calendar / History / Profile. Offers and
/// Notifications aren't tabs — Offers is reached by tapping a stat card on
/// Home, Notifications by the "Inbox" row on Profile (or the bell icon on
/// Home).
class AppShell extends StatefulWidget {
  const AppShell({super.key, this.readOnly = false});
  final bool readOnly;

  static AppShellState? of(BuildContext context) =>
      context.findAncestorStateOfType<AppShellState>();

  @override
  State<AppShell> createState() => AppShellState();
}

class AppShellState extends State<AppShell>
    with SingleTickerProviderStateMixin {
  /// Staff reconcile (offers + active attendance): every 30 s ±20 % while the
  /// app is in the foreground, background traffic, one run at a time, 429 /
  /// backoff, and one immediate refresh on resume after real backgrounding,
  /// also marked background (owner I1) ([PollScheduler]).
  /// It is this screen's only timer: the unread badge rides it at the badge's
  /// own cadence (every second run at 30 s, every run once the reconcile is
  /// at least as slow as the badge), as on iOS.
  static const reconcileInterval = Duration(seconds: 30);
  PollScheduler? _reconcile;
  NotificationsProvider? _badge;
  int _timerRuns = 0;

  /// While the realtime stream is live the reconcile is only a safety net
  /// ([realtimeFallbackPollInterval]); it reverts when the stream drops.
  RealtimeConnectionService? _realtime;
  @override
  void initState() {
    super.initState();
    if (!widget.readOnly) {
      final api = context.read<AuthProvider?>()?.api;
      _reconcile = PollScheduler(
        interval: reconcileInterval,
        identity: api == null ? null : () => api.sessionGeneration,
        task: _reconcileOnce,
      )..start();
      _badge = context.read<NotificationsProvider?>()
        ?..setBadgeReadByScreen(true);
      _realtime = context.read<RealtimeConnectionService?>()
        ?..addListener(_realtimeChanged);
      _realtimeChanged();
    }
  }

  /// The badge is due on any non-timer run (resume, visible, manual), on
  /// every run once the reconcile is at least as slow as the badge, and on
  /// every second timer run otherwise.
  bool _badgeDue(PollTrigger trigger) {
    final badge = _badge;
    final reconcile = _reconcile;
    if (badge == null || reconcile == null) return false;
    if (trigger != PollTrigger.timer) return true;
    final run = _timerRuns++;
    if (reconcile.interval >= badge.badgeInterval) return true;
    return run.isEven;
  }

  void _realtimeChanged() => _reconcile?.setInterval(
    _realtime?.isLive == true
        ? realtimeFallbackPollInterval
        : reconcileInterval,
  );

  Future<void> _reconcileOnce(PollTrigger trigger) async {
    if (!mounted) return;
    final offers = context.read<OffersProvider>();
    final attendance = context.read<AttendanceProvider>();
    final background = trigger.isBackground;
    final badge = _badgeDue(trigger) ? _badge : null;
    Object? badgeFailure;
    await Future.wait([
      offers.load(silent: true, background: background, joinInFlight: true),
      attendance.refreshActive(
        silent: true,
        background: background,
        // F4: an automatic run shares a read already in flight; a visible or
        // manual run (the person's) sends its own, unmarked.
        joinInFlight: background,
      ),
      if (badge != null)
        badge
            .pollUnreadCount(background: background)
            .catchError((Object error) {
              badgeFailure = error;
            }),
    ]);
    // Every provider keeps its last good state; the scheduler still needs to
    // know a read failed so it can back off (or honour Retry-After).
    // A 429 from any of the reads wins, so the scheduler honours the server's
    // Retry-After instead of an ordinary backoff.
    final failures = [
      offers.lastFailure,
      attendance.lastActiveFailure,
      badgeFailure,
    ].whereType<Object>().toList();
    if (failures.isEmpty) return;
    throw failures.firstWhere(
      (f) => f is ApiException && f.statusCode == 429,
      orElse: () => failures.first,
    );
  }

  int _index = 0;
  late final AnimationController _tabTransition = AnimationController(
    vsync: this,
    duration: AppMotion.tabTransition,
    value: 1,
  );

  void goToTab(int index) {
    if (index == _index) return;
    setState(() => _index = index);
    if (ShiftMotion.reduced(context)) {
      _tabTransition.value = 1;
    } else {
      _tabTransition.forward(from: 0);
    }
  }

  @override
  void dispose() {
    _realtime?.removeListener(_realtimeChanged);
    _reconcile?.dispose();
    _badge?.setBadgeReadByScreen(false);
    _tabTransition.dispose();
    super.dispose();
  }

  static const _screens = [
    ScheduleHomeScreen(),
    CalendarScreen(),
    HistoryScreen(),
    ProfileScreen(),
  ];

  @override
  Widget build(BuildContext context) {
    final curved = CurvedAnimation(
      parent: _tabTransition,
      curve: AppMotion.curve,
    );

    return Scaffold(
      // Scaffold reserves the bar extent on scrolling tabs; do not also add
      // that extent inside Calendar's list. Home alone extends underneath it.
      backgroundColor:
          Theme.of(context).platform == TargetPlatform.android && _index == 1
          ? (HomeAppearance.dark(context)
                ? const Color(0xFF202023)
                : CalendarTokens.background)
          : _index == 0
          ? HomeAppearance.base(context)
          : ScheduleTokens.homeBackground,
      extendBody: _index == 0,
      // A short crossfade + small directional shift (§46) applied on top of
      // the same persistent (lazy) `IndexedStack` — deliberately NOT an
      // `AnimatedSwitcher`/keyed-child swap, which would dispose and
      // recreate each tab's screen (losing scroll position and re-firing
      // `initState` data loads) every time the user switches away and back.
      body: FadeTransition(
        opacity: curved,
        child: SlideTransition(
          position: Tween<Offset>(
            begin: const Offset(0, 0.015),
            end: Offset.zero,
          ).animate(curved),
          // Audit F1: a tab is built, and so loads its data, only when it is
          // first opened (History's full attendance walk and Profile's
          // `/profile` read no longer run at sign-in for a tab nobody opens).
          child: LazyIndexedStack(
            index: _index,
            length: _screens.length,
            builder: (context, i) => TickerMode(
              enabled: i == _index,
              child: widget.readOnly && i != 3
                  ? const SafeArea(
                      child: Center(
                        child: Padding(
                          padding: EdgeInsets.all(24),
                          child: Text(
                            'Staff app\n\nYou are signed in as Internal Manager. Personal shifts, payslips and clocking require a Staff profile and are unavailable for this account.',
                          ),
                        ),
                      ),
                    )
                  : _screens[i],
            ),
          ),
        ),
      ),
      bottomNavigationBar: MovingTabBar(
        index: _index,
        onSelected: goToTab,
        homeTreatment: _index == 0,
      ),
    );
  }
}

import '../../core/widgets/schedule_feedback.dart';
import '../../core/widgets/venue_photo.dart';
import '../../core/widgets/home_header.dart';
import '../../core/widgets/home_scroll_frame.dart';
import '../../core/widgets/schedule_home_components.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../../core/auth/auth_provider.dart';
import '../../core/motion/shift_motion.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/theme/money.dart';
import '../../core/theme/shift_visual_style.dart';
import '../../navigation/app_shell.dart';
import '../notifications/notifications_provider.dart';
import '../notifications/notifications_screen.dart';
import '../offers/offers_provider.dart';
import '../offers/offers_screen.dart';
import '../offers/schedule_offers_screen.dart';
import '../offers/schedule_offer_detail_screen.dart';
import '../payslips/payslips_screen.dart';
import 'attendance_provider.dart';
import 'schedule_clock_screen.dart';
import 'home_dashboard_data.dart';
import 'widgets/upcoming_shift_deck.dart';
import 'widgets/upcoming_shift_card.dart';
import 'widgets/shift_routes.dart';
import '../../core/models/offer.dart';

/// Schedule is a presentation of the existing authenticated providers.
/// No API clients, data loads or attendance mutations are owned by this view.
class ScheduleHomeScreen extends StatefulWidget {
  const ScheduleHomeScreen({super.key});
  @override
  State<ScheduleHomeScreen> createState() => _ScheduleHomeScreenState();
}

class _ScheduleHomeScreenState extends State<ScheduleHomeScreen> {
  bool _mySpace = false;
  List<OfferSummary>? _displayedOffers;
  DateTime? _offersUpdatedAt;
  final _dismissed = <String>{};
  final _primaryKey = GlobalKey();
  bool _primaryHidden = false, _openingPrimary = false;

  Widget _primaryPanel(
    OfferSummary? offer, {
    required Color color,
    required Widget child,
    VoidCallback? onTap,
  }) {
    final surface = SchedulePanel(
      color: color,
      homeTreatment: true,
      radius: 26,
      child: child,
    );
    return SizedBox(
      key: _primaryKey,
      child: Opacity(
        opacity: _primaryHidden ? 0 : 1,
        child: SchedulePanel(
          color: color,
          homeTreatment: true,
          radius: 26,
          onTap: onTap == null || offer == null
              ? null
              : () => _openPrimary(offer, surface),
          child: child,
        ),
      ),
    );
  }

  Future<void> _openPrimary(OfferSummary offer, Widget sourceCard) async {
    if (_openingPrimary) return;
    _openingPrimary = true;
    final box = _primaryKey.currentContext!.findRenderObject()! as RenderBox;
    final route =
        pastelDetailRoute(
              source: box.localToGlobal(Offset.zero) & box.size,
              style: ShiftVisualStyle.forShift(offer.shiftId),
              reduced: ShiftMotion.reduced(context),
              name: '/shift/${offer.shiftId}',
              page: ScheduleOfferDetailScreen(offer: offer),
              sourceCard: sourceCard,
              sourceColor: HomeAppearance.peach(context),
            )
            as TransitionRoute<void>;
    final navigation = Navigator.of(context).push(route);
    void restore(AnimationStatus status) {
      if (mounted && status == AnimationStatus.dismissed) {
        setState(() => _primaryHidden = false);
      }
    }

    route.animation?.addStatusListener(restore);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && route.animation?.status != AnimationStatus.dismissed) {
        setState(() => _primaryHidden = true);
      }
    });
    try {
      await navigation;
      await route.completed;
    } finally {
      route.animation?.removeStatusListener(restore);
      if (mounted) {
        setState(() {
          _primaryHidden = false;
          _openingPrimary = false;
        });
      }
    }
  }

  void _push(Widget page) =>
      Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
  void _offers() => _push(const OffersScreen());
  void _schedule() => AppShell.of(context)?.goToTab(1);
  void _explain(String title, String message) => showScheduleSheet<void>(
    context: context,
    builder: (context) => Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: ScheduleTokens.heading.copyWith(
            color: HomeAppearance.ink(context),
          ),
        ),
        const SizedBox(height: 12),
        Text(
          message,
          style: ScheduleTokens.body.copyWith(
            color: HomeAppearance.ink(context),
          ),
        ),
        const SizedBox(height: 16),
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text('Got it'),
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final user = context.watch<AuthProvider>().user;
    final offers = context.watch<OffersProvider>();
    if (!offers.isLoading &&
        offers.loadError == null &&
        !identical(_displayedOffers, offers.offers)) {
      _displayedOffers = offers.offers;
      _offersUpdatedAt = DateTime.now();
    }
    final attendance = context.watch<AttendanceProvider>();
    final unread = context.watch<NotificationsProvider>().unreadCount;
    final data = HomeDashboardData(offers.offers);
    final first = user?.firstName.trim() ?? '';
    final last = user?.lastName.trim() ?? '';
    final initials =
        '${first.isEmpty ? '' : first[0]}${last.isEmpty ? '' : last[0]}'
            .toUpperCase();
    final hour = DateTime.now().hour;
    final greeting = hour < 12
        ? 'morning'
        : hour < 18
        ? 'afternoon'
        : 'evening';
    final loading = offers.isLoading || attendance.isLoadingActive;
    final reduced = ShiftMotion.reduced(context);
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        statusBarColor: Colors.transparent,
        systemNavigationBarColor: Colors.transparent,
      ),
      child: DecoratedBox(
        key: const ValueKey('schedule-home'),
        decoration: BoxDecoration(color: HomeAppearance.base(context)),
        child: SafeArea(
          top: false,
          bottom: false,
          child: HomeScrollFrame(
            headerBuilder: (collapse) => HomeHeader(
              first: first,
              greeting: greeting,
              initials: initials,
              unread: unread,
              mySpace: _mySpace,
              collapse: collapse,
              onProfile: () => AppShell.of(context)?.goToTab(3),
              onNotifications: () => _push(const NotificationsScreen()),
              onSpaceChanged: (v) => setState(() => _mySpace = v),
            ),

            // `offers.refresh()` is already silent internally (see
            // `OffersProvider.refresh`) — `RefreshIndicator`'s own spinner is
            // the loading indication for a pull-to-refresh; matching that
            // here avoids also flashing the body back to its skeleton state
            // underneath it.
            onRefresh: () => Future.wait([
              offers.refresh(),
              attendance.refreshActive(silent: true),
              attendance.loadHistory(silent: true, full: true),
            ]),
            children: [
              Padding(
                padding: EdgeInsets.fromLTRB(
                  20,
                  HomeAppearance.compactHome(MediaQuery.of(context)) ? 8 : 20,
                  20,
                  0,
                ),
                child: AnimatedSwitcher(
                  duration: reduced
                      ? Duration.zero
                      : ScheduleTokens.styleMotion,
                  switchInCurve: Curves.easeOutCubic,
                  switchOutCurve: Curves.easeInCubic,
                  transitionBuilder: (child, animation) => FadeTransition(
                    opacity: animation,
                    child: SlideTransition(
                      position: Tween<Offset>(
                        begin: const Offset(0, .015),
                        end: Offset.zero,
                      ).animate(animation),
                      child: child,
                    ),
                  ),
                  child: offers.loadError != null && offers.offers.isEmpty
                      ? Column(
                          children: [
                            Text(
                              offers.loadError!,
                              style: ScheduleTokens.body
                                  .copyWith(color: HomeAppearance.ink(context))
                                  .copyWith(color: ScheduleTokens.errorText),
                            ),
                            TextButton(
                              onPressed: offers.refresh,
                              child: Text('Retry'),
                            ),
                          ],
                        )
                      : _mySpace
                      ? _personal(data, loading)
                      : _organization(data, attendance, loading),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _organization(
    HomeDashboardData data,
    AttendanceProvider attendance,
    bool loading,
  ) {
    final live = attendance.active?.isOpen == true ? attendance.active : null;
    final today = live == null
        ? data.primary
        : context
              .read<OffersProvider>()
              .offers
              .where((offer) => offer.shiftId == live.shiftId)
              .firstOrNull;
    final role = live?.roleName ?? today?.roleName;
    final venue = (live?.venueName ?? today?.venueName)?.trim();
    final hasShift = live != null || today != null;
    final start = live?.startsAt ?? today?.startsAt;
    final end = live?.endsAt ?? today?.endsAt;
    // Only show supplementary fields when they belong to the displayed shift.
    final details = live == null || live.shiftId == today?.shiftId
        ? today
        : null;
    final address = details?.venueAddress?.trim();
    final hasAddress = address != null && address.isNotEmpty;
    final venueLabel = venue?.isNotEmpty == true
        ? venue!
        : hasAddress
        ? 'Venue not specified'
        : 'Venue details pending';
    final spacious = MediaQuery.sizeOf(context).height >= 820;
    final summaryLabel = ScheduleTokens.label.copyWith(
      fontFamily: 'CrewflowArial',
      letterSpacing: 0,
    );
    final summaryBody = ScheduleTokens.body.copyWith(
      fontFamily: 'CrewflowArial',
      letterSpacing: 0,
    );
    // Intrinsic content height grows for long names/accessibility text. Avoid
    // adding artificial blank space proportional to the text scale.
    final height = spacious ? 186.0 : 166.0;
    // The owner's single "Clock in/out" action is offered only when there
    // is something to clock: an open attendance, or today's shift that has
    // not already ended (main's eligibility; the clock screen and the server
    // still enforce it). A confirmed shift for today that has already ended
    // is a distinct state from "clockable now".
    final isCompletedToday =
        !loading &&
        live == null &&
        today != null &&
        (const {
              'clockedOut',
              'complete',
              'expired',
              'ended',
            }.contains(today.presentation?.state) ||
            (today.presentation == null &&
                DateTime.now().isAfter(today.endsAt)) ||
            attendance.history.any(
              (record) => record.shiftId == today.shiftId && record.hasEnded,
            ));
    final canClock =
        !loading &&
        (live != null ||
            (today != null &&
                !isCompletedToday &&
                (today.presentation?.isToday ?? data.today != null)));
    return Column(
      key: const ValueKey('organization-view'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'Offer Details',
          style: ScheduleTokens.heading.copyWith(
            fontWeight: FontWeight.w700,
            color: HomeAppearance.ink(context),
          ),
        ),
        Text(
          loading
              ? 'Updating your offers\u2026'
              : _offersUpdatedAt == null
              ? 'Update unavailable'
              : 'Updated at ${DateFormat('h:mm a').format(_offersUpdatedAt!)}',
          style: ScheduleTokens.label.copyWith(
            fontSize: 11,
            color: HomeAppearance.muted(context),
          ),
        ),
        SizedBox(
          height: HomeAppearance.compactHome(MediaQuery.of(context)) ? 8 : 14,
        ),
        IntrinsicHeight(
          child: ConstrainedBox(
            constraints: BoxConstraints(minHeight: height),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(
                  flex: 6,
                  child: _primaryPanel(
                    today,
                    color: HomeAppearance.peach(context),
                    // Priority matches the heading text below ("Live Shift" vs
                    // "Today's Shift"): a live clock-in always wins, so tapping
                    // never contradicts what the card just told the user it
                    // was showing (previously `today` took priority even while
                    // live, sending a tap on a card labelled "Live Shift" to
                    // the static confirmed-offer page instead of the running
                    // clock).
                    onTap: loading
                        ? null
                        : live != null
                        ? () => _push(const ScheduleClockScreen())
                        : today != null
                        ? () => _push(
                            ScheduleOfferDetailScreen(
                              offer: today,
                              visualStyle: ShiftVisualStyle.forShift(
                                today.shiftId,
                              ),
                            ),
                          )
                        : null,
                    child: Column(
                      key: const ValueKey('home-primary-shift-content'),
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                live != null
                                    ? 'Live Shift'
                                    : today?.presentation?.homeLabel ??
                                          (data.today == null && today != null
                                              ? 'Next Shift'
                                              : "Today's Shift"),
                                style: summaryLabel.copyWith(
                                  color: HomeAppearance.ink(context),
                                  fontSize: 12,
                                  height: 1.15,
                                ),
                              ),
                            ),
                            if (details != null)
                              Text(
                                payRateLabel(details.payRatePence),
                                maxLines: 1,
                                softWrap: false,
                                style: summaryLabel.copyWith(
                                  color: HomeAppearance.ink(context),
                                  fontSize: 10,
                                ),
                              ),
                          ],
                        ),
                        const Divider(height: 12, color: ScheduleTokens.border),
                        if (loading)
                          Expanded(
                            child: Center(
                              child: Text(
                                'Loading…',
                                style: summaryLabel.copyWith(
                                  color: HomeAppearance.muted(context),
                                ),
                              ),
                            ),
                          )
                        else if (!hasShift)
                          Expanded(
                            child: Center(
                              child: Text(
                                'No Shift',
                                textAlign: TextAlign.center,
                                style: summaryBody.copyWith(
                                  color: HomeAppearance.ink(context),
                                ),
                              ),
                            ),
                          )
                        else ...[
                          Row(
                            children: [
                              VenuePhoto(
                                fileId: details?.venuePhotoFileId,
                                size: 28,
                                circle: true,
                                placeholderColor: Colors.white,
                                iconSize: 17,
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  role ?? '',
                                  style: summaryBody.copyWith(
                                    fontSize: 16,
                                    height: 1.2,
                                    fontWeight: FontWeight.w700,
                                    color: HomeAppearance.ink(context),
                                  ),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 8),
                          Text(
                            venueLabel,
                            softWrap: true,
                            overflow: TextOverflow.clip,
                            textAlign: TextAlign.left,
                            style: summaryBody
                                .copyWith(color: HomeAppearance.ink(context))
                                .copyWith(
                                  fontWeight: FontWeight.w600,
                                  fontSize: 12,
                                  height: 1.35,
                                ),
                          ),
                          if (hasAddress) ...[
                            const SizedBox(height: 3),
                            Text(
                              address,
                              softWrap: true,
                              style: summaryLabel
                                  .copyWith(
                                    color: HomeAppearance.muted(context),
                                  )
                                  .copyWith(fontSize: 11, height: 1.4),
                            ),
                          ],
                          const SizedBox(height: 8),
                          const Spacer(),
                          Text(
                            '${DateFormat('hh:mm a').format(start!.toLocal())} – ${DateFormat('hh:mm a').format(end!.toLocal())}',
                            style: summaryLabel.copyWith(
                              color: HomeAppearance.ink(context),
                              fontSize: 12,
                              height: 1.3,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  flex: 5,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(
                        child: SchedulePanel(
                          color: HomeAppearance.neutral(context),
                          homeTreatment: true,
                          radius: 26,
                          elevation: 1,
                          onTap: loading
                              ? null
                              : () => _push(
                                  const ScheduleOffersScreen(confirmed: true),
                                ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                'Open Shifts\nConfirmed',
                                style: summaryLabel.copyWith(
                                  color: HomeAppearance.muted(context),
                                  fontSize: 13,
                                  height: 1.0,
                                ),
                              ),
                              SizedBox(height: spacious ? 16 : 8),
                              Text(
                                loading
                                    ? 'Loading…'
                                    : '${data.confirmed} ${data.confirmed == 1 ? 'Shift' : 'Shifts'} \u2013\n${data.confirmed > 0 ? 'Join!' : 'View'}',
                                style: summaryBody
                                    .copyWith(
                                      color: HomeAppearance.ink(context),
                                    )
                                    .copyWith(
                                      fontSize: 20,
                                      height: 1.0,
                                      fontWeight: FontWeight.w700,
                                    ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Material(
                        color: HomeAppearance.clock(context),
                        borderRadius: BorderRadius.circular(16),
                        child: InkWell(
                          borderRadius: BorderRadius.circular(16),
                          onTap: canClock
                              ? () => _push(const ScheduleClockScreen())
                              : null,
                          child: ConstrainedBox(
                            constraints: const BoxConstraints(minHeight: 48),
                            child: Container(
                              alignment: Alignment.center,
                              padding: const EdgeInsets.all(8),
                              child: Text(
                                loading ? 'Loading\u2026' : 'Clock in/out',
                                textAlign: TextAlign.center,
                                style: summaryBody
                                    .copyWith(
                                      color: HomeAppearance.ink(context),
                                    )
                                    .copyWith(
                                      fontSize: 13,
                                      fontWeight: FontWeight.w600,
                                      color: canClock
                                          ? HomeAppearance.clockInk(context)
                                          : HomeAppearance.clockInk(
                                              context,
                                            ).withValues(alpha: .6),
                                    ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
        SizedBox(
          height: HomeAppearance.compactHome(MediaQuery.of(context)) ? 8 : 14,
        ),
        LayoutBuilder(
          builder: (context, constraints) => UpcomingShiftDeck(
            offers: data.upcoming,
            loading: loading,
            schedule: true,
            homeTreatment: true,
            cardHeight: UpcomingShiftCard.homeHeightFor(
              context,
              offers: data.upcoming,
              cardWidth: constraints.maxWidth,
            ),
          ),
        ),
      ],
    );
  }

  Widget _personal(HomeDashboardData data, bool loading) => Column(
    key: const ValueKey('my-space-view'),
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      if (_dismissed.length < 2) ...[
        Text(
          'First steps',
          style: ScheduleTokens.heading.copyWith(
            color: HomeAppearance.ink(context),
          ),
        ),
        const SizedBox(height: 14),
        if (!_dismissed.contains('discover'))
          _step(
            'discover',
            'Discover the app',
            Icons.play_circle_outline,
            () => _explain(
              'Discover the app',
              'Review invitations in Offers, see confirmed shifts in Calendar, '
                  'and check completed work in History. Use the Home clock action for your scheduled shift.',
            ),
          ),
        if (!_dismissed.contains('availability'))
          _step(
            'availability',
            'My availability',
            Icons.check_circle_outline,
            () => _explain(
              'My availability',
              'Availability editing is not available in the staff app yet. '
                  'Contact your organization to update your availability.',
            ),
          ),
      ],
      const SizedBox(height: 6),
      Text(
        'Overview',
        style: ScheduleTokens.heading.copyWith(
          color: HomeAppearance.ink(context),
        ),
      ),
      const SizedBox(height: 14),
      Container(
        decoration: ScheduleTokens.panel(HomeAppearance.neutral(context)),
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          children: [
            _overview(
              'Offers',
              Icons.event_available_outlined,
              loading ? '—' : '${data.pending}',
              _offers,
            ),
            _overview(
              'Confirmed',
              Icons.calendar_today_outlined,
              loading ? '—' : '${data.confirmed}',
              () => _push(const ScheduleOffersScreen(confirmed: true)),
            ),
            _overview(
              'Upcoming shift',
              Icons.schedule,
              loading ? '—' : '${data.upcoming.length}',
              _schedule,
            ),
            _overview(
              'Payslip',
              Icons.receipt_long_outlined,
              '—',
              () => _push(const PayslipsScreen()),
            ),
          ],
        ),
      ),
    ],
  );

  Widget _step(String id, String title, IconData icon, VoidCallback onTap) =>
      Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: DecoratedBox(
          decoration: ScheduleTokens.panel(
            HomeAppearance.neutral(context),
            lifted: true,
          ),
          child: ListTile(
            minTileHeight: 64,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(24),
            ),
            leading: Icon(icon, size: 20, color: HomeAppearance.ink(context)),
            title: Text(
              title,
              style: ScheduleTokens.body.copyWith(
                color: HomeAppearance.ink(context),
              ),
            ),
            onTap: onTap,
            trailing: IconButton(
              tooltip: 'Dismiss $title',
              icon: const Icon(Icons.close, size: 18),
              color: HomeAppearance.muted(context),
              onPressed: () => setState(() => _dismissed.add(id)),
            ),
          ),
        ),
      );
  Widget _overview(
    String title,
    IconData icon,
    String count,
    VoidCallback? onTap,
  ) => ListTile(
    minTileHeight: 50,
    enabled: onTap != null,
    onTap: onTap,
    leading: Icon(icon, size: 20, color: HomeAppearance.ink(context)),
    title: Text(
      title,
      style: ScheduleTokens.body.copyWith(color: HomeAppearance.ink(context)),
    ),
    trailing: Text(
      count,
      style: ScheduleTokens.label
          .copyWith(color: HomeAppearance.muted(context))
          .copyWith(color: HomeAppearance.ink(context)),
    ),
  );
}

import '../../core/widgets/crew_spinner.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../../core/models/offer.dart';
import '../../core/motion/shift_motion.dart';
import '../../core/theme/money.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/theme/shift_visual_style.dart';
import '../../core/widgets/history_period.dart';
import '../../core/widgets/schedule_feedback.dart';
import '../home/attendance_provider.dart';
import '../offers/offers_provider.dart';
import '../offers/schedule_offer_detail_screen.dart';
import 'staff_history.dart';

/// Uses the existing payroll-approved eligibility rules and complete history feed.
class HistoryScreen extends StatefulWidget {
  const HistoryScreen({super.key});
  @override
  State<HistoryScreen> createState() => _HistoryScreenState();
}

class _HistoryScreenState extends State<HistoryScreen> {
  HistoryFilter _filter = HistoryFilter.all;
  HistoryPeriod _period = HistoryPeriod.all();

  /// Audit F1: the tab is built on its first open, so the history read starts
  /// after the first frame. Until it starts, an empty list is "loading", not
  /// "no shifts yet".
  bool _firstReadPending = true;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      // A rebuild of its own: a reused history (owner M2) sends no request and
      // so notifies nothing.
      setState(() => _firstReadPending = false);
      // Owner M2: a history loaded under 10 s ago is shown as it is.
      context.read<AttendanceProvider>().loadHistory(reuseRecent: true);
    });
  }

  // Pull-to-refresh walks the whole history again (owner M5).
  Future<void> _refresh() => Future.wait([
    context.read<AttendanceProvider>().loadHistory(full: true),
    context.read<OffersProvider>().refresh(),
  ]);
  Future<void> _dates() async {
    final next = await pickHistoryPeriod(context, _period, staff: true);
    if (next != null && mounted) setState(() => _period = next);
  }

  @override
  Widget build(BuildContext context) {
    final attendance = context.watch<AttendanceProvider>();
    final offers = context.watch<OffersProvider>();
    final all = buildStaffHistory(
      history: attendance.history,
      offers: offers.offers,
    );
    final periodRows = all.where((r) => _period.contains(r.startsAt)).toList();
    final visible = periodRows.where((r) => r.matches(_filter)).toList();
    final attention = periodRows.where((r) => r.needsAttention).length;
    final completed = periodRows.where((r) => !r.needsAttention);
    final metric = switch (_filter) {
      HistoryFilter.all => periodRows.fold(
        0,
        (n, r) => n + (r.attendance.payrollApprovedPence ?? 0),
      ),
      HistoryFilter.needsAttention => attention,
      HistoryFilter.completed => completed.fold(
        0,
        (n, r) => n + (r.attendance.workedMinutes ?? 0),
      ),
    };
    final label = switch (_filter) {
      HistoryFilter.all => 'Approved pay',
      HistoryFilter.needsAttention => 'Shifts needing attention',
      HistoryFilter.completed => 'Total hours worked',
    };
    String value(int n) => switch (_filter) {
      HistoryFilter.all => formatPence(n),
      HistoryFilter.needsAttention => '$n',
      HistoryFilter.completed => _hours(n),
    };
    final loading =
        (attendance.isLoadingHistory || _firstReadPending) &&
        attendance.history.isEmpty;
    final dark = Theme.of(context).brightness == Brightness.dark;
    final reduced = ShiftMotion.reduced(context);
    final months = visible
        .map((r) => DateFormat('MMMM yyyy').format(r.startsAt.toLocal()))
        .toSet();
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light,
      child: Scaffold(
        backgroundColor: dark ? const Color(0xFF1A1A1D) : Colors.white,
        body: CrewRefreshIndicator(
          onRefresh: _refresh,
          edgeOffset: MediaQuery.paddingOf(context).top,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: EdgeInsets.zero,
            children: [
              Container(
                key: const ValueKey('staff-history-header'),
                padding: EdgeInsets.fromLTRB(
                  24,
                  MediaQuery.paddingOf(context).top + 18,
                  24,
                  26,
                ),
                decoration: const BoxDecoration(
                  color: Colors.black,
                  borderRadius: BorderRadius.vertical(
                    bottom: Radius.circular(32),
                  ),
                ),
                child: Column(
                  children: [
                    const Text(
                      'History',
                      style: TextStyle(
                        color: Colors.white,
                        fontSize: 20,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 24),
                    Text(
                      label,
                      style: const TextStyle(
                        color: Color(0xFFAAA7AF),
                        fontSize: 12,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Semantics(
                      label: loading
                          ? 'Loading $label'
                          : '${value(metric)} $label',
                      child: ExcludeSemantics(
                        child: TweenAnimationBuilder<double>(
                          key: ValueKey(_filter),
                          tween: Tween(end: metric.toDouble()),
                          duration: reduced
                              ? Duration.zero
                              : const Duration(milliseconds: 500),
                          builder: (_, number, _) => Text(
                            loading ? '\u2014' : value(number.round()),
                            key: const ValueKey('staff-history-metric'),
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 42,
                              height: 1.2,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 18),
                    OutlinedButton.icon(
                      onPressed: _dates,
                      style: OutlinedButton.styleFrom(
                        foregroundColor: Colors.white,
                        side: const BorderSide(color: Colors.white24),
                        minimumSize: const Size(0, 48),
                      ),
                      icon: const Icon(Icons.calendar_today_outlined, size: 16),
                      label: Text(_period.label),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: EdgeInsets.fromLTRB(
                  20,
                  22,
                  20,
                  MediaQuery.viewPaddingOf(context).bottom + 110,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      decoration: BoxDecoration(
                        color: dark
                            ? const Color(0xFF29282E)
                            : const Color(0xFFF3F2F7),
                        borderRadius: BorderRadius.circular(24),
                      ),
                      child: Stack(
                        children: [
                          Positioned.fill(
                            top: 4,
                            bottom: 4,
                            child: AnimatedAlign(
                              key: const ValueKey('staff-history-selection'),
                              curve: historyEase,
                              alignment: Alignment(
                                -1 + _filter.index.toDouble(),
                                0,
                              ),
                              duration: reduced
                                  ? Duration.zero
                                  : const Duration(milliseconds: 220),
                              child: FractionallySizedBox(
                                widthFactor: 1 / 3,
                                heightFactor: 1,
                                child: DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: dark
                                        ? const Color(0xFFEEEBF4)
                                        : const Color(0xFF222225),
                                    borderRadius: BorderRadius.circular(24),
                                  ),
                                ),
                              ),
                            ),
                          ),
                          Row(
                            children: [
                              for (final (f, title) in const [
                                (HistoryFilter.all, 'All shifts'),
                                (
                                  HistoryFilter.needsAttention,
                                  'Needs attention',
                                ),
                                (HistoryFilter.completed, 'Completed'),
                              ])
                                Expanded(
                                  child: Semantics(
                                    selected: f == _filter,
                                    child: TextButton(
                                      style: TextButton.styleFrom(
                                        foregroundColor: f == _filter
                                            ? (dark
                                                  ? const Color(0xFF242128)
                                                  : Colors.white)
                                            : (dark
                                                  ? const Color(0xFFB5B0BF)
                                                  : const Color(0xFF686570)),
                                        splashFactory: NoSplash.splashFactory,
                                        overlayColor: Colors.transparent,
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 4,
                                          vertical: 10,
                                        ),
                                        minimumSize: const Size(0, 48),
                                      ),
                                      onPressed: () =>
                                          setState(() => _filter = f),
                                      child: Text(
                                        title,
                                        textAlign: TextAlign.center,
                                        style: const TextStyle(fontSize: 12),
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 24),
                    if (attendance.historyLoadError != null)
                      ScheduleMessageCard(
                        title: 'History unavailable',
                        message: attendance.historyLoadError,
                        kind: ScheduleMessageKind.error,
                        actionLabel: 'Retry',
                        onAction: attendance.loadHistory,
                      )
                    else if (loading)
                      const Center(child: CrewSpinner())
                    else if (visible.isEmpty)
                      _EmptyHistory(
                        filter: _filter,
                        selectedPeriod: !_period.allDates && all.isNotEmpty,
                      )
                    else
                      for (final month in months) ...[
                        Padding(
                          padding: const EdgeInsets.only(bottom: 12, top: 8),
                          child: Text(
                            month,
                            style: TextStyle(
                              fontSize: 12,
                              color: dark
                                  ? Colors.white60
                                  : ScheduleTokens.muted,
                            ),
                          ),
                        ),
                        for (final row in visible.where(
                          (r) =>
                              DateFormat(
                                'MMMM yyyy',
                              ).format(r.startsAt.toLocal()) ==
                              month,
                        ))
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: _HistoryCard(
                              entry: row,
                              offer: offers.offers
                                  .where((o) => o.shiftId == row.shiftId)
                                  .firstOrNull,
                            ),
                          ),
                        const SizedBox(height: 12),
                      ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _hours(int minutes) =>
    '${minutes ~/ 60}h ${(minutes % 60).toString().padLeft(2, '0')}m';

class _EmptyHistory extends StatelessWidget {
  const _EmptyHistory({required this.filter, required this.selectedPeriod});
  final HistoryFilter filter;
  final bool selectedPeriod;
  @override
  Widget build(BuildContext context) {
    final attention = filter == HistoryFilter.needsAttention;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 48, horizontal: 12),
      child: Column(
        children: [
          const Icon(Icons.history, size: 44, color: ScheduleTokens.muted),
          const SizedBox(height: 16),
          Text(
            attention
                ? 'Nothing needs attention'
                : selectedPeriod
                ? 'No shifts in this period'
                : 'No approved shifts yet',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w700,
              color: HomeAppearance.ink(context),
            ),
          ),
          const SizedBox(height: 8),
          Text(
            attention
                ? 'Approved shifts with a correction or dispute will show up here.'
                : selectedPeriod
                ? 'Choose another date range to see your approved shifts.'
                : 'Finished shifts appear here once your payroll has been approved.',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 13,
              height: 1.5,
              color: HomeAppearance.muted(context),
            ),
          ),
        ],
      ),
    );
  }
}

class _HistoryCard extends StatelessWidget {
  const _HistoryCard({required this.entry, required this.offer});
  final StaffHistoryEntry entry;
  final OfferSummary? offer;
  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final status = entry.needsAttention ? 'Needs attention' : 'Completed';
    final pay = entry.attendance.payrollApprovedPence;
    final amount = pay == null ? '\u2014' : formatPence(pay);
    final current = offer;
    return Semantics(
      button: current != null,
      label:
          '${entry.role}, ${entry.venue}, ${DateFormat.yMMMMd().format(entry.startsAt.toLocal())}, $status, $amount, ${_hours(entry.attendance.workedMinutes ?? 0)} worked',
      child: Material(
        color: dark ? const Color(0xFF26262C) : const Color(0xFFF4F3F8),
        borderRadius: BorderRadius.circular(16),
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: current == null
              ? null
              : () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => ScheduleOfferDetailScreen(
                      offer: current,
                      visualStyle: ShiftVisualStyle.forShift(entry.shiftId),
                    ),
                  ),
                ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            child: Row(
              children: [
                Container(
                  width: 36,
                  height: 36,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: dark
                        ? const Color(0xFF36363E)
                        : const Color(0xFFE9E5F1),
                  ),
                  child: Text(
                    '${entry.startsAt.toLocal().day}',
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: HomeAppearance.ink(context),
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        entry.role,
                        style: TextStyle(
                          fontSize: 14,
                          height: 1.4,
                          fontWeight: FontWeight.w600,
                          color: HomeAppearance.ink(context),
                        ),
                      ),
                      Text(
                        status,
                        style: TextStyle(
                          fontSize: 12,
                          height: 1.4,
                          color: entry.needsAttention
                              ? (dark
                                    ? const Color(0xFFF19B9B)
                                    : const Color(0xFFB33A3A))
                              : (dark
                                    ? const Color(0xFF83CBB7)
                                    : const Color(0xFF167C66)),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    amount,
                    textAlign: TextAlign.right,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w500,
                      color: HomeAppearance.ink(context),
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

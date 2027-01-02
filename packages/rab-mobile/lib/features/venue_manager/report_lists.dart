import 'dart:async';
import '../../core/widgets/crew_spinner.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import '../../core/motion/shift_motion.dart';
import '../../core/widgets/history_period.dart';
import 'shift_staff_screens.dart';
import 'package:provider/provider.dart';

import '../../core/api/api_client.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/widgets/schedule_feedback.dart';
import '../../core/widgets/schedule_toast.dart';
import 'report_event_card.dart';
import 'shift_report.dart';
import 'shift_report_screen.dart';
import 'venue_manager_provider.dart';
import 'venue_manager_screens.dart';

/// Current Reports: upcoming/current shifts, outstanding work, and sent reports for five hours after delivery.
class VenueReportsScreen extends StatelessWidget {
  const VenueReportsScreen({super.key});

  @override
  Widget build(BuildContext context) => VmPage(
    title: 'Reports',
    child: _guarded(
      const ReportBucketList(
        bucket: 'current',
        heading: '',
        intro: '',
        emptyTitle: 'No current reports.',
        emptyMessage: 'Sent reports move to History five hours after delivery.',
      ),
    ),
  );
}

/// Existing History route; Reports below keeps its original bucket presentation.
class VenueHistoryScreen extends StatelessWidget {
  const VenueHistoryScreen({super.key});
  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: Theme.of(context).colorScheme.surface,
    body: _guarded(const _HistoryContent()),
  );
}

/// Same guard as every Venue Manager page: a revoked permission (403) or a first load that failed replaces the list
/// with the error state and drops its rows (an outage keeps them, with a notice); no report permission, no list.
Widget _guarded(Widget list) => VmData(
  keepContentWhileRefreshing: true,
  builder: (p) => p.allows('report.view')
      ? list
      : const Center(
          child: ScheduleMessageCard(
            title: 'Reports are not available for this account.',
            kind: ScheduleMessageKind.error,
          ),
        ),
);

class ReportBucketList extends StatefulWidget {
  const ReportBucketList({
    super.key,
    required this.bucket,
    required this.heading,
    required this.intro,
    required this.emptyTitle,
    required this.emptyMessage,
  });
  final String bucket, heading, intro, emptyTitle, emptyMessage;

  @override
  State<ReportBucketList> createState() => _ReportBucketListState();
}

class _ReportBucketListState extends State<ReportBucketList> {
  static const _pageSize = 30;
  final _rows = <ReportSummary>[];
  int _total = 0, _page = 0;
  bool _loading = true, _loadingMore = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _reload();
  }

  /// [background]: the re-read after a provider refresh (resume, realtime),
  /// automatic traffic, as in [_HistoryContentState].
  Future<void> _reload({bool background = false}) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    final provider = context.read<VenueManagerProvider>();
    try {
      final r = await provider.loadReports(
        widget.bucket,
        limit: _pageSize,
        background: background,
      );
      if (!mounted) return;
      setState(() {
        _rows
          ..clear()
          ..addAll(r.rows);
        _total = r.total;
        _page = 1;
      });
    } catch (e) {
      // BUG-022: a revoked permission clears every Venue Manager list (and
      // so this one), never only this list's own error line.
      if (provider.permissionLost(e) || !mounted) return;
      setState(
        () => _error = userMessageFor(e, fallback: 'Could not load reports.'),
      );
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _more() async {
    if (_loadingMore || _rows.length >= _total) return;
    setState(() => _loadingMore = true);
    final provider = context.read<VenueManagerProvider>();
    try {
      final r = await provider.loadReports(
        widget.bucket,
        page: _page + 1,
        limit: _pageSize,
      );
      if (!mounted) return;
      setState(() {
        final seen = _rows.map((x) => x.shiftId).toSet();
        _rows.addAll(r.rows.where((x) => !seen.contains(x.shiftId)));
        _total = r.total;
        _page++;
      });
    } catch (e) {
      // BUG-022: a 403 is not a "load more" failure: every list goes.
      if (provider.permissionLost(e) || !mounted) return;
      // The loaded rows stay usable; only "load more" failed.
      ScheduleToast.showError(
        context,
        e,
        fallback: 'Could not load more reports.',
      );
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  Future<void> _open(ReportSummary r) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ShiftReportScreen(shiftId: r.shiftId),
      ),
    );
    if (mounted) await _reload();
  }

  DateTime? _seenRefresh;

  @override
  Widget build(BuildContext context) {
    // Re-fetch whenever the provider completes a refresh (pull-to-refresh elsewhere, app resume).
    final refreshed = context.select<VenueManagerProvider, DateTime?>(
      (p) => p.updatedAt,
    );
    if (_seenRefresh == null) {
      _seenRefresh = refreshed;
    } else if (refreshed != _seenRefresh) {
      _seenRefresh = refreshed;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _reload(background: true);
      });
    }
    if (_loading && _rows.isEmpty) {
      return const Center(child: CrewSpinner());
    }
    return CrewRefreshIndicator(
      onRefresh: _reload,
      child: NotificationListener<ScrollNotification>(
        onNotification: (n) {
          if (n.metrics.pixels > n.metrics.maxScrollExtent - 300) _more();
          return false;
        },
        child: ListView(
          key: PageStorageKey('reports-${widget.bucket}'),
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(ScheduleTokens.homeInset),
          children: [
            if (widget.heading.isNotEmpty) ...[
              Text(widget.heading, style: ScheduleTokens.heading),
              const SizedBox(height: 8),
            ],
            if (widget.intro.isNotEmpty) ...[
              Text(widget.intro, style: ScheduleTokens.label),
              const SizedBox(height: 20),
            ],
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 14),
                child: ScheduleMessageCard(
                  title: _error!,
                  kind: ScheduleMessageKind.error,
                ),
              ),
            if (_rows.isEmpty && _error == null)
              ScheduleMessageCard(
                title: widget.emptyTitle,
                message: widget.emptyMessage,
              ),
            for (final r in _rows)
              ReportEventCard(
                report: r,
                eventName: context
                    .watch<VenueManagerProvider>()
                    .partyNameForShift(r.shiftId),
                onTap: () => _open(r),
              ),
            if (_loadingMore)
              const Center(
                child: Padding(
                  padding: EdgeInsets.all(12),
                  child: CrewSpinner(),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// The clock History reads "this month" (its opening period) from. Always
/// [DateTime.now] in the app; tests pin it so their rows do not depend on
/// today's date.
@visibleForTesting
DateTime Function() venueHistoryClock = DateTime.now;

/// Owner decision 2027-01-02 (History on the 1st, option b): when the month
/// History opens on ([opening]) has no shift at all (whatever the tab) and the
/// month before has at least one, History opens on that month instead. One
/// month back only: null when this month has shifts or both months are empty.
/// Display only; every row is still the server's scoped report list.
@visibleForTesting
HistoryPeriod? previousMonthFallback(
  List<ReportSummary> rows,
  DateTime opening,
) {
  final current = HistoryPeriod.month(opening);
  if (rows.any((r) => current.contains(r.startsAt))) return null;
  final previous = HistoryPeriod.month(
    DateTime(opening.year, opening.month - 1),
  );
  return rows.any((r) => previous.contains(r.startsAt)) ? previous : null;
}

/// Read every authorized page from both server buckets: outstanding attendance
/// can exist in both. Never publish a partial count when a page fails.
Future<List<ReportSummary>> loadCompleteHistory(
  Future<({List<ReportSummary> rows, int total})> Function(
    String bucket,
    int page,
  )
  fetch,
) async {
  final all = <String, ReportSummary>{};
  for (final bucket in ['history', 'current']) {
    final seen = <String>{};
    var page = 1;
    while (true) {
      final result = await fetch(bucket, page++);
      final before = seen.length;
      for (final row in result.rows) {
        seen.add(row.shiftId);
        all[row.shiftId] = row;
      }
      if (seen.length >= result.total) break;
      if (seen.length == before) {
        throw StateError('History changed while loading. Please retry.');
      }
    }
  }
  return all.values.toList()..sort((a, b) => b.startsAt.compareTo(a.startsAt));
}

class _HistoryContent extends StatefulWidget {
  const _HistoryContent();
  @override
  State<_HistoryContent> createState() => _HistoryContentState();
}

class _HistoryContentState extends State<_HistoryContent> {
  List<ReportSummary> _rows = [];
  final Set<String> _approved = {};
  // Per shift: whether every staff row is reviewed, and the summary
  // signature it was computed from. A detail is fetched again only when that
  // shift's own summary changed (or after it was opened), never for every
  // shift on every refresh.
  final Map<String, ({String signature, bool approved})> _approval = {};
  HistoryPeriod _period = HistoryPeriod.month(venueHistoryClock());

  /// Whether the opening-month check ([previousMonthFallback]) has run. It
  /// runs once, on the first list that loads after the tab opens; a later
  /// refresh or a period the manager picked never moves the period. A failed
  /// load leaves it false on purpose, so the first load that succeeds (e.g.
  /// Retry) can still fall back: nothing was shown yet.
  bool _openingChecked = false;

  /// The opening month when History fell back to the month before it.
  DateTime? _fellBackFrom;
  int _filter = 0, _generation = 0;
  bool _loading = true;
  String? _error;
  DateTime? _seenRefresh;
  Timer? _refreshDebounce;
  static const _labels = ['Shifts given', 'Need review', 'Approved'];
  @override
  void initState() {
    super.initState();
    _reload();
  }

  @override
  void dispose() {
    _refreshDebounce?.cancel();
    super.dispose();
  }

  static String _signature(ReportSummary r) => [
    r.shiftStatus,
    r.reportStatus,
    r.filledCount,
    r.staffCount,
    r.clockedOut,
    r.noShows,
    r.lifecycle.displayStatus,
    r.lifecycle.needsAttendanceReview,
    r.lifecycle.deliveryState,
  ].join('|');

  Future<void> _reload({bool background = false}) async {
    final generation = ++_generation;
    final provider = context.read<VenueManagerProvider>();
    // The current list stays on screen while it refreshes; only a first
    // load (nothing to show yet) shows the spinner.
    setState(() {
      _loading = _rows.isEmpty;
      _error = null;
    });
    try {
      final rows = await loadCompleteHistory(
        (bucket, page) => provider.loadReports(
          bucket,
          page: page,
          limit: 100,
          background: background,
        ),
      );
      // The opening-month check, before the detail reads below so they read
      // the period that will be shown. Applied with the rows (one setState),
      // so the empty opening month never flashes.
      var period = _period;
      DateTime? fellBackFrom;
      if (!_openingChecked) {
        final previous = previousMonthFallback(rows, _period.start);
        if (previous != null) {
          fellBackFrom = _period.start;
          period = previous;
        }
      }
      // Phase B M6 (#538): the row says itself whether every seat is
      // reviewed, so no report is read for it. Only a row from a server
      // without that field falls back to reading its report (as before).
      for (final r in rows) {
        final all = r.allStaffReviewed;
        if (all != null) {
          _approval[r.shiftId] = (signature: _signature(r), approved: all);
        }
      }
      final stale = rows
          .where(
            (r) =>
                r.allStaffReviewed == null &&
                period.contains(r.startsAt) &&
                _approval[r.shiftId]?.signature != _signature(r),
          )
          .toList();
      // Bounded concurrency; existing scoped detail endpoint is the authority.
      for (var i = 0; i < stale.length; i += 4) {
        if (!mounted || generation != _generation) return;
        final batch = stale.skip(i).take(4).toList();
        final details = await Future.wait(
          batch.map(
            (r) => provider.loadReport(r.shiftId, background: background),
          ),
        );
        for (var j = 0; j < batch.length; j++) {
          final detail = details[j];
          _approval[batch[j].shiftId] = (
            signature: _signature(batch[j]),
            approved:
                detail.staff.isNotEmpty &&
                detail.staff.every((s) => s.attendanceReviewed),
          );
        }
      }
      if (!mounted || generation != _generation) return;
      final ids = rows.map((r) => r.shiftId).toSet();
      _approval.removeWhere((id, _) => !ids.contains(id));
      setState(() {
        if (!_openingChecked) {
          _openingChecked = true;
          _period = period;
          _fellBackFrom = fellBackFrom;
        }
        _rows = rows;
        _approved
          ..clear()
          ..addAll([
            for (final e in _approval.entries)
              if (e.value.approved) e.key,
          ]);
        _loading = false;
      });
    } catch (e) {
      // BUG-022: a revoked permission clears every Venue Manager list, even
      // when a newer reload overtook this one or the screen was left (fail
      // closed) and even with rows on screen (never kept after a 403).
      if (provider.permissionLost(e)) return;
      if (!mounted || generation != _generation) return;
      final message = userMessageFor(
        e,
        fallback: 'Could not load all history. Please retry.',
      );
      if (_rows.isNotEmpty) {
        // Keep what is on screen; say the refresh failed.
        setState(() => _loading = false);
        ScheduleToast.show(context, message, kind: ScheduleMessageKind.error);
        return;
      }
      setState(() {
        _rows = [];
        _approved.clear();
        _loading = false;
        _error = message;
      });
    }
  }

  Future<void> _open(ReportSummary report) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) =>
            report.lifecycle.needsAttendanceReview ||
                _approved.contains(report.shiftId)
            ? ShiftReportScreen(shiftId: report.shiftId)
            : VenueSentShiftDetail(shiftId: report.shiftId),
      ),
    );
    // Anything may have changed for this shift while it was open.
    _approval.remove(report.shiftId);
    if (mounted) await _reload();
  }

  @override
  Widget build(BuildContext context) {
    final refresh = context.select<VenueManagerProvider, DateTime?>(
      (p) => p.updatedAt,
    );
    if (refresh != _seenRefresh) {
      final hadRefresh = _seenRefresh != null;
      _seenRefresh = refresh;
      if (hadRefresh) {
        // Provider refreshes can arrive in bursts (realtime, resume, pull to
        // refresh elsewhere): one quiet reload after they settle.
        _refreshDebounce?.cancel();
        _refreshDebounce = Timer(const Duration(milliseconds: 600), () {
          if (mounted) _reload(background: true);
        });
      }
    }
    final dark = Theme.of(context).brightness == Brightness.dark;
    final ink = dark ? const Color(0xFFEEEDF1) : ScheduleTokens.ink;
    final muted = dark ? const Color(0xFFAAA7B2) : ScheduleTokens.muted;
    final surface = dark ? const Color(0xFF242327) : Colors.white;
    final visible = _rows
        .where(
          (r) =>
              _period.contains(r.startsAt) &&
              (_filter == 0 ||
                  (_filter == 1
                      ? r.lifecycle.needsAttendanceReview
                      : _approved.contains(r.shiftId))),
        )
        .toList();
    final motion = ShiftMotion.reduced(context)
        ? Duration.zero
        : const Duration(milliseconds: 220);
    // Only while History shows the month it fell back to, and only while the
    // opening month still has no shift (a later January shift makes the line
    // untrue; the period itself stays, as the owner asked).
    final from = _fellBackFrom;
    final fallbackNote =
        from != null &&
            !_rows.any((r) => HistoryPeriod.month(from).contains(r.startsAt))
        ? 'No shifts yet in ${DateFormat('MMMM').format(from)}. '
              'Showing ${DateFormat('MMMM').format(_period.start)}.'
        : null;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light,
      child: CrewRefreshIndicator(
        onRefresh: _reload,
        child: ListView(
          key: const PageStorageKey('reports-history'),
          physics: const AlwaysScrollableScrollPhysics(),
          padding: EdgeInsets.zero,
          children: [
            Container(
              decoration: const BoxDecoration(
                color: Colors.black,
                borderRadius: BorderRadius.vertical(
                  bottom: Radius.circular(32),
                ),
              ),
              padding: const EdgeInsets.fromLTRB(24, 8, 24, 28),
              child: SafeArea(
                bottom: false,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Row(
                      children: [
                        if (Navigator.of(context).canPop())
                          BackButton(color: Colors.white),
                        const Expanded(
                          child: Text(
                            'History',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Colors.white,
                              fontSize: 20,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 24),
                    Text(
                      [
                        'Total shifts given',
                        'Shifts needing review',
                        'Approved shifts',
                      ][_filter],
                      style: const TextStyle(
                        color: Color(0xFFB6B6BA),
                        fontSize: 12,
                      ),
                    ),
                    Semantics(
                      label: _loading
                          ? 'Loading history'
                          : _error != null
                          ? 'History unavailable'
                          : '${visible.length} ${_labels[_filter]}',
                      liveRegion: true,
                      child: ExcludeSemantics(
                        child: _loading || _error != null
                            ? const Text(
                                '\u2014',
                                style: TextStyle(
                                  fontSize: 42,
                                  height: 1.2,
                                  color: Colors.white,
                                ),
                              )
                            : TweenAnimationBuilder<double>(
                                tween: Tween(end: visible.length.toDouble()),
                                duration: ShiftMotion.reduced(context)
                                    ? Duration.zero
                                    : const Duration(milliseconds: 720),
                                curve: Curves.easeOutCubic,
                                builder: (_, value, _) => Text(
                                  '${value.round()}',
                                  style: const TextStyle(
                                    fontSize: 42,
                                    height: 1.2,
                                    fontWeight: FontWeight.w600,
                                    color: Colors.white,
                                  ),
                                ),
                              ),
                      ),
                    ),
                    const SizedBox(height: 16),
                    OutlinedButton.icon(
                      style: OutlinedButton.styleFrom(
                        foregroundColor: Colors.white,
                        side: const BorderSide(color: Color(0xFF454548)),
                        minimumSize: const Size(0, 48),
                      ),
                      onPressed: () async {
                        final period = await pickHistoryPeriod(
                          context,
                          _period,
                          staff: true,
                        );
                        if (period != null && mounted) {
                          setState(() {
                            _period = period;
                            _openingChecked = true;
                            _fellBackFrom = null;
                          });
                          await _reload();
                        }
                      },
                      icon: const Icon(Icons.calendar_today_outlined, size: 16),
                      label: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Flexible(child: Text(_period.label)),
                          const SizedBox(width: 8),
                          const Icon(Icons.keyboard_arrow_down, size: 16),
                        ],
                      ),
                    ),
                    if (fallbackNote != null) ...[
                      const SizedBox(height: 8),
                      Text(
                        fallbackNote,
                        key: const ValueKey('history-fallback-note'),
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          color: Color(0xFFB6B6BA),
                          fontSize: 12,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  LayoutBuilder(
                    builder: (context, constraints) => Container(
                      padding: const EdgeInsets.all(4),
                      decoration: BoxDecoration(
                        color: dark
                            ? const Color(0xFF29282E)
                            : const Color(0xFFEFEDF1),
                        borderRadius: BorderRadius.circular(28),
                      ),
                      child: Stack(
                        children: [
                          Positioned.fill(
                            child: AnimatedAlign(
                              alignment: Alignment(_filter - 1.0, 0),
                              duration: motion,
                              curve: const Cubic(.22, 1, .36, 1),
                              child: FractionallySizedBox(
                                widthFactor: 1 / 3,
                                heightFactor: 1,
                                child: DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: dark ? Colors.white : Colors.black,
                                    borderRadius: BorderRadius.circular(24),
                                  ),
                                ),
                              ),
                            ),
                          ),
                          Row(
                            children: List.generate(
                              3,
                              (i) => Expanded(
                                child: Semantics(
                                  selected: _filter == i,
                                  child: TextButton(
                                    style: TextButton.styleFrom(
                                      textStyle: Theme.of(context)
                                          .textTheme
                                          .labelMedium
                                          ?.copyWith(
                                            fontSize: 12,
                                            fontWeight: FontWeight.w500,
                                          ),
                                      foregroundColor: _filter == i
                                          ? (dark ? Colors.black : Colors.white)
                                          : muted,
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 4,
                                        vertical: 12,
                                      ),
                                    ),
                                    onPressed: () =>
                                        setState(() => _filter = i),
                                    child: Text(
                                      _labels[i],
                                      textAlign: TextAlign.center,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 24),
                  if (_loading)
                    const Center(
                      child: Padding(
                        padding: EdgeInsets.all(32),
                        child: CrewSpinner(),
                      ),
                    )
                  else if (_error != null)
                    ScheduleMessageCard(
                      title: _error!,
                      kind: ScheduleMessageKind.error,
                      actionLabel: 'Retry',
                      onAction: _reload,
                    )
                  else if (visible.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 40),
                      child: Column(
                        children: [
                          Icon(
                            _filter == 1
                                ? Icons.check_circle_outline
                                : Icons.history,
                            size: 32,
                            color: muted,
                          ),
                          const SizedBox(height: 16),
                          Text(
                            _filter == 1
                                ? 'Nothing to review'
                                : _filter == 2
                                ? 'No approved shifts yet'
                                : 'No shifts in this period',
                            style: TextStyle(
                              color: ink,
                              fontSize: 18,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 8),
                          Text(
                            'Choose another period to see more history.',
                            textAlign: TextAlign.center,
                            style: TextStyle(color: muted),
                          ),
                        ],
                      ),
                    )
                  else ...[
                    Text(
                      'Shift history',
                      style: TextStyle(
                        color: ink,
                        fontWeight: FontWeight.w600,
                        fontSize: 18,
                      ),
                    ),
                    const SizedBox(height: 16),
                    for (var i = 0; i < visible.length; i++) ...[
                      if (i == 0 ||
                          DateFormat(
                                'yyyyMM',
                              ).format(visible[i].startsAt.toLocal()) !=
                              DateFormat(
                                'yyyyMM',
                              ).format(visible[i - 1].startsAt.toLocal()))
                        Padding(
                          padding: const EdgeInsets.only(top: 8, bottom: 12),
                          child: Text(
                            DateFormat(
                              'MMMM yyyy',
                            ).format(visible[i].startsAt.toLocal()),
                            style: TextStyle(color: muted, fontSize: 13),
                          ),
                        ),
                      Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: Material(
                          key: ValueKey(
                            'report-event-card-${visible[i].shiftId}',
                          ),
                          color: surface,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(16),
                            side: BorderSide(
                              color: dark
                                  ? const Color(0xFF343238)
                                  : const Color(0xFFEAE8EE),
                            ),
                          ),
                          child: InkWell(
                            borderRadius: BorderRadius.circular(16),
                            onTap: () => _open(visible[i]),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 12,
                                vertical: 16,
                              ),
                              child: Row(
                                children: [
                                  Container(
                                    width: 44,
                                    padding: const EdgeInsets.symmetric(
                                      vertical: 12,
                                    ),
                                    decoration: BoxDecoration(
                                      color: dark
                                          ? const Color(0xFF35303F)
                                          : const Color(0xFFEDE9F7),
                                      borderRadius: BorderRadius.circular(16),
                                    ),
                                    child: Column(
                                      children: [
                                        Text(
                                          '${visible[i].startsAt.toLocal().day}',
                                          style: TextStyle(
                                            color: ink,
                                            fontSize: 20,
                                            fontWeight: FontWeight.w600,
                                          ),
                                        ),
                                        Text(
                                          DateFormat('MMM').format(
                                            visible[i].startsAt.toLocal(),
                                          ),
                                          style: TextStyle(
                                            color: muted,
                                            fontSize: 12,
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                  const SizedBox(width: 12),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          visible[i].roleName,
                                          style: TextStyle(
                                            color: ink,
                                            fontWeight: FontWeight.w600,
                                            fontSize: 14,
                                          ),
                                        ),
                                        const SizedBox(height: 4),
                                        Text(
                                          visible[i].venueName,
                                          style: TextStyle(
                                            color: muted,
                                            fontSize: 12,
                                          ),
                                        ),
                                        const SizedBox(height: 8),
                                        Text(
                                          visible[i]
                                                  .lifecycle
                                                  .needsAttendanceReview
                                              ? 'Need review'
                                              : _approved.contains(
                                                  visible[i].shiftId,
                                                )
                                              ? 'Approved'
                                              : visible[i]
                                                    .lifecycle
                                                    .displayLabel,
                                          style: TextStyle(
                                            color:
                                                visible[i]
                                                    .lifecycle
                                                    .needsAttendanceReview
                                                ? (dark
                                                      ? const Color(0xFFF4C891)
                                                      : const Color(0xFF80551E))
                                                : muted,
                                            fontSize: 12,
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Icon(
                                    Icons.chevron_right,
                                    size: 18,
                                    color: muted,
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ],
                  const SizedBox(height: 100),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

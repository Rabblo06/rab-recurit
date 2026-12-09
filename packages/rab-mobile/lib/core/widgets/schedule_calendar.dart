import 'crew_spinner.dart';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/physics.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import '../motion/shift_motion.dart';
import '../theme/calendar_tokens.dart';
import 'schedule_feedback.dart';
export '../theme/calendar_tokens.dart';

/// Role adapters supply authorized records and their existing details action.
class ScheduleCalendarEntry {
  const ScheduleCalendarEntry({
    required this.id,
    required this.start,
    required this.end,
    required this.builder,
    this.status = CalendarStatus.confirmed,
  });
  final String id;
  final DateTime start, end;
  final WidgetBuilder builder;
  final CalendarStatus status;
}

List<ScheduleCalendarEntry> scheduleEntriesOn(
  List<ScheduleCalendarEntry> entries,
  DateTime day,
) =>
    entries
        .where(
          (e) =>
              e.start.toLocal().isBefore(
                DateTime(day.year, day.month, day.day + 1),
              ) &&
              e.end.toLocal().isAfter(day),
        )
        .toList()
      ..sort((a, b) => a.start.compareTo(b.start));

String scheduleSummary(
  List<ScheduleCalendarEntry> entries, {
  String noun = 'shift',
}) {
  if (entries.isEmpty) return '0 ${noun}s';
  final minutes = entries.fold<int>(
    0,
    (sum, e) => sum + math.max(0, e.end.difference(e.start).inMinutes),
  );
  final hours = minutes / 60;
  final value = hours == hours.roundToDouble()
      ? hours.toStringAsFixed(0)
      : hours.toStringAsFixed(1);
  return '${entries.length} $noun${entries.length == 1 ? '' : 's'} \u00b7 $value ${hours == 1 ? 'hour' : 'hours'}';
}

/// One calendar layout and motion implementation for Staff and Venue Manager.
class ScheduleCalendar extends StatefulWidget {
  const ScheduleCalendar({
    super.key,
    required this.entries,
    required this.emptyTitle,
    this.emptyMessage = 'No venue shifts are scheduled for this date.',
    this.recordNoun = 'shift',
    this.legend = const [CalendarStatus.confirmed, CalendarStatus.open],
    this.now,
    this.onProfile,
    this.onRefresh,
    this.onRetry,
    this.loading = false,
    this.agendaStyle = false,
    this.error,
  });
  final List<ScheduleCalendarEntry> entries;
  final String emptyTitle, emptyMessage, recordNoun;
  final List<CalendarStatus> legend;
  final DateTime? now;
  final VoidCallback? onProfile, onRetry;
  final Future<void> Function()? onRefresh;
  final bool loading;
  final bool agendaStyle;
  final String? error;
  @override
  State<ScheduleCalendar> createState() => _ScheduleCalendarState();
}

enum _CalendarPanel { days, months, years }

class _ScheduleCalendarState extends State<ScheduleCalendar>
    with SingleTickerProviderStateMixin {
  late DateTime selected = DateUtils.dateOnly((widget.now ?? DateTime.now()));
  late DateTime viewed = DateTime(selected.year, selected.month);
  late bool month = !widget.agendaStyle;
  late DateTime weekStart = DateTime(
    selected.year,
    selected.month,
    selected.day - 3,
  );
  final _agendaScroll = ScrollController();
  int _scrollRequest = 0;
  bool _autoScrolling = false;
  Size? _lastSize;
  bool? _lastReduced;
  final dayKeys = <String, GlobalKey>{};
  final _dayFocus = FocusNode(debugLabel: 'Calendar days');
  final _titleFocus = FocusNode(debugLabel: 'Calendar month and year');
  late DateTime _focusedDay = selected;
  late int _chooserYear = viewed.year;
  late int _yearPage = 2020 + ((viewed.year - 2020) ~/ 12) * 12;
  _CalendarPanel _panel = _CalendarPanel.days;
  late final AnimationController _strip;
  int direction = 1;
  bool get _dark => Theme.of(context).brightness == Brightness.dark;
  Color get _panelInk => _dark ? const Color(0xFFF4F4F5) : CalendarTokens.ink;
  Color get _panelMuted =>
      _dark ? const Color(0xFFB1B0BA) : CalendarTokens.muted;
  Color get _panelSurface => _dark ? const Color(0xFF29292E) : Colors.white;
  Color get _panelAccent =>
      _dark ? const Color(0xFFE5E1F5) : const Color(0xFF171719);
  bool get reduced => ShiftMotion.reduced(context);
  Duration motion(int ms) => Duration(milliseconds: reduced ? 0 : ms);

  static int _monthIndex(DateTime date) => date.year * 12 + date.month - 1;
  static DateTime _fromIndex(int index) =>
      DateTime(index ~/ 12, index % 12 + 1);
  static DateTime _clampDay(DateTime date, int year, int month) => DateTime(
    year,
    month,
    math.min(date.day, DateUtils.getDaysInMonth(year, month)),
  );

  @override
  void initState() {
    super.initState();
    _strip = AnimationController.unbounded(
      vsync: this,
      value: _monthIndex(viewed).toDouble(),
    );
  }

  @override
  void dispose() {
    _scrollRequest++;
    _agendaScroll.dispose();
    _strip.dispose();
    _dayFocus.dispose();
    _titleFocus.dispose();
    super.dispose();
  }

  void _showMonth(DateTime next, {DateTime? focus}) {
    if (next.year < 2020 || next.year > 2100) return;
    final target = _monthIndex(next).toDouble();
    final previous = _strip.value;
    setState(() {
      direction = target < previous ? -1 : 1;
      viewed = DateTime(next.year, next.month);
      _focusedDay = focus ?? _clampDay(_focusedDay, next.year, next.month);
    });
    if (reduced) {
      _strip.value = target;
    } else {
      // Arc's strip model: rapid taps retarget the same motion, while a year
      // jump travels one adjacent pane instead of sweeping through 12 months.
      if ((target - previous).abs() > 2) {
        _strip.value = target - direction;
      }
      _strip.animateWith(
        SpringSimulation(ShiftMotion.settle, _strip.value, target, 0),
      );
    }
  }

  void moveMonth(int delta) {
    final next = DateTime(viewed.year, viewed.month + delta);
    _showMonth(next);
  }

  void pickDate() => setState(() {
    if (_panel == _CalendarPanel.days) {
      _chooserYear = viewed.year;
      _panel = _CalendarPanel.months;
    } else if (_panel == _CalendarPanel.months) {
      _yearPage = 2020 + ((_chooserYear - 2020) ~/ 12) * 12;
      _panel = _CalendarPanel.years;
    } else {
      _panel = _CalendarPanel.days;
    }
  });

  void _closeChooser() {
    setState(() => _panel = _CalendarPanel.days);
    _titleFocus.requestFocus();
  }

  void _selectDay(DateTime day) {
    setState(() {
      selected = day;
      _focusedDay = day;
    });
    _dayFocus.requestFocus();
  }

  KeyEventResult _onCalendarKey(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent && event is! KeyRepeatEvent) {
      return KeyEventResult.ignored;
    }
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.escape && _panel != _CalendarPanel.days) {
      _closeChooser();
      return KeyEventResult.handled;
    }
    if (!_dayFocus.hasPrimaryFocus || _panel != _CalendarPanel.days) {
      return KeyEventResult.ignored;
    }
    if (key == LogicalKeyboardKey.enter || key == LogicalKeyboardKey.space) {
      _selectDay(_focusedDay);
      return KeyEventResult.handled;
    }
    final weekStart = MaterialLocalizations.of(context).firstDayOfWeekIndex;
    final weekday = (_focusedDay.weekday % 7 - weekStart + 7) % 7;
    final delta = switch (key) {
      LogicalKeyboardKey.arrowLeft => -1,
      LogicalKeyboardKey.arrowRight => 1,
      LogicalKeyboardKey.arrowUp => -7,
      LogicalKeyboardKey.arrowDown => 7,
      LogicalKeyboardKey.home => -weekday,
      LogicalKeyboardKey.end => 6 - weekday,
      _ => null,
    };
    DateTime? next;
    if (delta != null) {
      next = DateTime(
        _focusedDay.year,
        _focusedDay.month,
        _focusedDay.day + delta,
      );
    } else if (key == LogicalKeyboardKey.pageUp ||
        key == LogicalKeyboardKey.pageDown) {
      final amount =
          (key == LogicalKeyboardKey.pageUp ? -1 : 1) *
          (HardwareKeyboard.instance.isShiftPressed ? 12 : 1);
      final nextMonth = DateTime(_focusedDay.year, _focusedDay.month + amount);
      next = _clampDay(_focusedDay, nextMonth.year, nextMonth.month);
    }
    if (next == null) return KeyEventResult.ignored;
    if (next.isBefore(DateTime(2020))) next = DateTime(2020);
    if (next.isAfter(DateTime(2100, 12, 31))) next = DateTime(2100, 12, 31);
    _showMonth(next, focus: next);
    return KeyEventResult.handled;
  }

  void _cancelAgendaScroll() {
    _scrollRequest++;
    if (_autoScrolling && _agendaScroll.hasClients) {
      _agendaScroll.jumpTo(_agendaScroll.offset);
    }
    _autoScrolling = false;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final size = MediaQuery.sizeOf(context);
    final noMotion = ShiftMotion.reduced(context);
    if ((_lastSize != null && _lastSize != size) ||
        (_lastReduced != null && _lastReduced != noMotion)) {
      _cancelAgendaScroll();
    }
    _lastSize = size;
    _lastReduced = noMotion;
  }

  void _selectAgendaDay(DateTime day) {
    _cancelAgendaScroll();
    setState(() {
      selected = day;
      _focusedDay = day;
      viewed = DateTime(day.year, day.month);
      _strip.value = _monthIndex(viewed).toDouble();
    });
    final request = ++_scrollRequest;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted ||
          request != _scrollRequest ||
          month ||
          !_agendaScroll.hasClients) {
        return;
      }
      final target = dayKeys[day.toIso8601String()]?.currentContext
          ?.findRenderObject();
      if (target == null) return;
      final position = _agendaScroll.position;
      final y =
          (RenderAbstractViewport.of(
                    target,
                  ).getOffsetToReveal(target, 0).offset -
                  16)
              .clamp(position.minScrollExtent, position.maxScrollExtent)
              .toDouble();
      _autoScrolling = true;
      if (reduced) {
        _agendaScroll.jumpTo(y);
      } else {
        await _agendaScroll.animateTo(
          y,
          duration: motion(320),
          curve: Curves.easeOutCubic,
        );
      }
      if (mounted && request == _scrollRequest) _autoScrolling = false;
    });
  }

  void _moveWeek(int delta) {
    final next = DateTime(
      weekStart.year,
      weekStart.month,
      weekStart.day + delta * 7,
    );
    if (next.year < 2020 || next.year > 2100) return;
    final day = DateTime(
      selected.year,
      selected.month,
      selected.day + delta * 7,
    );
    setState(() => weekStart = next);
    _selectAgendaDay(day);
  }

  Widget _header() => Container(
    key: const ValueKey('calendar-fixed-header'),
    decoration: const BoxDecoration(
      color: Color(0xFF111111),
      borderRadius: BorderRadius.vertical(bottom: Radius.circular(28)),
    ),
    child: SafeArea(
      bottom: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(22, 20, 22, 20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              DateFormat('MMMM yyyy').format(viewed),
              style: const TextStyle(
                fontSize: 24,
                fontWeight: FontWeight.w600,
                letterSpacing: -.5,
                color: Colors.white,
              ),
            ),
            const SizedBox(height: 20),
            _toggle(),
            if (widget.agendaStyle && !month) ...[
              Row(
                children: [
                  IconButton(
                    tooltip: 'Previous week',
                    onPressed: () => _moveWeek(-1),
                    icon: const Icon(Icons.chevron_left, color: Colors.white70),
                  ),
                  Expanded(
                    child: Text(
                      '${DateFormat('d MMM').format(weekDays.first)} - ${DateFormat('d MMM').format(weekDays.last)}',
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontSize: 11,
                        color: Colors.white60,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: 'Next week',
                    onPressed: () => _moveWeek(1),
                    icon: const Icon(
                      Icons.chevron_right,
                      color: Colors.white70,
                    ),
                  ),
                ],
              ),
              _weekStrip(),
            ],
          ],
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final entries = scheduleEntriesOn(widget.entries, selected);
    return PopScope(
      canPop: _panel == _CalendarPanel.days,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _panel != _CalendarPanel.days) _closeChooser();
      },
      child: AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.light,
        child: Scaffold(
          backgroundColor: Theme.of(context).brightness == Brightness.dark
              ? const Color(0xFF202023)
              : CalendarTokens.background,
          body: Column(
            children: [
              _header(),
              Expanded(
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    return CrewRefreshIndicator(
                      onRefresh: () async {
                        _cancelAgendaScroll();
                        if (widget.onRefresh != null) {
                          await widget.onRefresh!();
                        } else {
                          widget.onRetry?.call();
                        }
                      },
                      child: Listener(
                        onPointerDown: (_) => _cancelAgendaScroll(),
                        onPointerSignal: (_) => _cancelAgendaScroll(),
                        child: SingleChildScrollView(
                          key: const ValueKey('calendar-agenda-scroll'),
                          controller: _agendaScroll,
                          physics: const AlwaysScrollableScrollPhysics(),
                          padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              if (month) ...[
                                _calendar(),
                                const SizedBox(height: 14),
                              ],
                              if (widget.loading)
                                const _CalendarLoading()
                              else if (widget.error != null)
                                ScheduleMessageCard(
                                  title: 'Calendar unavailable',
                                  message:
                                      'Could not load your schedule. Please try again.',
                                  kind: ScheduleMessageKind.error,
                                  actionLabel: 'Retry',
                                  onAction: widget.onRefresh ?? widget.onRetry,
                                )
                              else if (widget.agendaStyle && !month) ...[
                                _agenda(),
                                SizedBox(
                                  height: math.max(
                                    0,
                                    constraints.maxHeight - 80,
                                  ),
                                ),
                              ] else
                                _dayContent(entries),
                            ],
                          ),
                        ),
                      ),
                    );
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  List<DateTime> get weekDays => List.generate(
    7,
    (i) => DateTime(weekStart.year, weekStart.month, weekStart.day + i),
  );

  Widget _weekStrip() => LayoutBuilder(
    builder: (context, constraints) {
      final wideText = MediaQuery.textScalerOf(context).scale(12) > 17;
      return SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(
          key: const ValueKey('calendar-week-strip'),
          children: [
            for (final day in weekDays)
              SizedBox(
                width: wideText ? 56 : math.max(44, constraints.maxWidth / 7),
                child: Semantics(
                  selected: DateUtils.isSameDay(day, selected),
                  button: true,
                  label: DateFormat('EEEE d MMMM yyyy').format(day),
                  child: InkWell(
                    key: ValueKey(
                      'week-day-${DateFormat('yyyy-MM-dd').format(day)}',
                    ),
                    borderRadius: BorderRadius.circular(14),
                    onTap: () => _selectAgendaDay(day),
                    child: ExcludeSemantics(
                      child: AnimatedContainer(
                        duration: motion(200),
                        margin: const EdgeInsets.symmetric(horizontal: 2),
                        constraints: const BoxConstraints(minHeight: 52),
                        padding: const EdgeInsets.symmetric(vertical: 8),
                        decoration: BoxDecoration(
                          color: DateUtils.isSameDay(day, selected)
                              ? const Color(0xFFF8F8F5)
                              : Colors.transparent,
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: Column(
                          children: [
                            Text(
                              DateFormat('E').format(day),
                              style: TextStyle(
                                fontSize: 10,
                                color: DateUtils.isSameDay(day, selected)
                                    ? CalendarTokens.muted
                                    : Colors.white60,
                              ),
                            ),
                            const SizedBox(height: 3),
                            Text(
                              '${day.day}',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w700,
                                color: DateUtils.isSameDay(day, selected)
                                    ? CalendarTokens.ink
                                    : Colors.white,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      );
    },
  );

  Widget _agenda() => Column(
    key: const ValueKey('venue-week-agenda'),
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      if (weekDays.every(
        (day) => scheduleEntriesOn(widget.entries, day).isEmpty,
      ))
        Padding(
          padding: const EdgeInsets.only(left: 44, bottom: 16),
          child: Text(
            widget.emptyTitle,
            style: const TextStyle(fontSize: 12, color: CalendarTokens.muted),
          ),
        ),
      for (final day in weekDays)
        Padding(
          key: dayKeys.putIfAbsent(day.toIso8601String(), () => GlobalKey()),
          padding: const EdgeInsets.only(bottom: 16),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: 40,
                child: Semantics(
                  selected: DateUtils.isSameDay(day, selected),
                  button: true,
                  label: 'Select ${DateFormat('EEEE d MMMM yyyy').format(day)}',
                  child: InkWell(
                    onTap: () => _selectAgendaDay(day),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 48),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            DateFormat('E').format(day),
                            style: const TextStyle(
                              fontSize: 10,
                              color: CalendarTokens.muted,
                            ),
                          ),
                          Text(
                            '${day.day}',
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (scheduleEntriesOn(widget.entries, day).isEmpty)
                      const SizedBox(height: 64),
                    for (final item in scheduleEntriesOn(widget.entries, day))
                      Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: item.builder(context),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
    ],
  );

  Widget _toggle() => Container(
    height: 48,
    padding: const EdgeInsets.all(3),
    decoration: const ShapeDecoration(
      color: Color(0xFF242426),
      shape: StadiumBorder(),
    ),
    child: LayoutBuilder(
      builder: (context, constraints) => Stack(
        children: [
          AnimatedAlign(
            duration: motion(240),
            curve: Curves.easeOutCubic,
            alignment: month ? Alignment.centerRight : Alignment.centerLeft,
            child: Container(
              width: constraints.maxWidth / 2,
              decoration: const ShapeDecoration(
                color: Colors.white,
                shape: StadiumBorder(),
              ),
            ),
          ),
          Row(
            children: [
              for (final isMonth in [false, true])
                Expanded(
                  child: Semantics(
                    selected: month == isMonth,
                    child: TextButton.icon(
                      onPressed: () {
                        _cancelAgendaScroll();
                        setState(() {
                          month = isMonth;
                          _panel = _CalendarPanel.days;
                          if (!isMonth) {
                            selected = DateUtils.dateOnly(
                              (widget.now ?? DateTime.now()),
                            );
                            viewed = DateTime(selected.year, selected.month);
                            _focusedDay = selected;
                            _strip.value = _monthIndex(viewed).toDouble();
                            weekStart = DateTime(
                              selected.year,
                              selected.month,
                              selected.day - 3,
                            );
                          }
                        });
                        if (!isMonth && widget.agendaStyle) {
                          _selectAgendaDay(selected);
                        } else if (_agendaScroll.hasClients) {
                          _agendaScroll.jumpTo(0);
                        }
                      },
                      style: TextButton.styleFrom(
                        foregroundColor: month == isMonth
                            ? CalendarTokens.ink
                            : Colors.white60,
                        padding: EdgeInsets.zero,
                        minimumSize: const Size(0, 42),
                      ),
                      icon: Icon(
                        isMonth
                            ? Icons.calendar_month_outlined
                            : Icons.person_outline,
                        size: 15,
                      ),
                      label: Text(
                        isMonth ? 'Month' : 'Today',
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    ),
  );

  Widget _calendar() {
    final firstWeekday = MaterialLocalizations.of(context).firstDayOfWeekIndex;
    final scale = MediaQuery.textScalerOf(context).scale(14) / 14;
    final rowHeight = scale > 1.3 ? 48.0 : 40.0;
    final widthLabels = MaterialLocalizations.of(context).narrowWeekdays;
    final title = switch (_panel) {
      _CalendarPanel.days => DateFormat(
        scale > 1.3 ? 'MMM yyyy' : 'MMMM yyyy',
      ).format(viewed),
      _CalendarPanel.months => '$_chooserYear',
      _CalendarPanel.years => '$_yearPage–${math.min(_yearPage + 11, 2100)}',
    };
    final previousDisabled = switch (_panel) {
      _CalendarPanel.days => viewed.year == 2020 && viewed.month == 1,
      _CalendarPanel.months => _chooserYear == 2020,
      _CalendarPanel.years => _yearPage == 2020,
    };
    final nextDisabled = switch (_panel) {
      _CalendarPanel.days => viewed.year == 2100 && viewed.month == 12,
      _CalendarPanel.months => _chooserYear == 2100,
      _CalendarPanel.years => _yearPage + 12 > 2100,
    };
    void step(int delta) {
      if (_panel == _CalendarPanel.days) {
        moveMonth(delta);
      } else {
        setState(() {
          direction = delta;
          if (_panel == _CalendarPanel.months) {
            _chooserYear += delta;
          } else {
            _yearPage += delta * 12;
          }
        });
      }
    }

    return Focus(
      onKeyEvent: _onCalendarKey,
      child: Container(
        key: const ValueKey('month-calendar-card'),
        padding: const EdgeInsets.fromLTRB(12, 6, 12, 10),
        decoration: BoxDecoration(
          color: _panelSurface,
          borderRadius: BorderRadius.circular(24),
          boxShadow: CalendarTokens.shadow,
        ),
        child: Column(
          children: [
            Row(
              children: [
                Expanded(
                  child: TextButton(
                    key: const ValueKey('calendar-month-year'),
                    focusNode: _titleFocus,
                    onPressed: pickDate,
                    style: TextButton.styleFrom(
                      foregroundColor: _panelInk,
                      padding: const EdgeInsets.only(left: 2),
                      alignment: Alignment.centerLeft,
                    ),
                    child: Row(
                      children: [
                        Flexible(
                          child: AnimatedSwitcher(
                            duration: motion(200),
                            child: Text(
                              title,
                              key: ValueKey('calendar-title-$title'),
                              style: TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(width: 4),
                        AnimatedRotation(
                          turns: _panel == _CalendarPanel.days ? 0 : .5,
                          duration: motion(200),
                          child: const Icon(
                            Icons.keyboard_arrow_down,
                            size: 16,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                IconButton(
                  key: const ValueKey('calendar-previous'),
                  tooltip: _panel == _CalendarPanel.days
                      ? 'Previous month'
                      : _panel == _CalendarPanel.months
                      ? 'Previous year'
                      : 'Previous 12 years',
                  onPressed: previousDisabled ? null : () => step(-1),
                  icon: Icon(Icons.chevron_left, size: 18, color: _panelMuted),
                  constraints: const BoxConstraints.tightFor(
                    width: 40,
                    height: 44,
                  ),
                ),
                IconButton(
                  key: const ValueKey('calendar-next'),
                  tooltip: _panel == _CalendarPanel.days
                      ? 'Next month'
                      : _panel == _CalendarPanel.months
                      ? 'Next year'
                      : 'Next 12 years',
                  onPressed: nextDisabled ? null : () => step(1),
                  icon: Icon(Icons.chevron_right, size: 18, color: _panelMuted),
                  constraints: const BoxConstraints.tightFor(
                    width: 40,
                    height: 44,
                  ),
                ),
              ],
            ),
            TweenAnimationBuilder<double>(
              key: ValueKey('calendar-panel-${_panel.name}'),
              tween: Tween(begin: reduced ? 1 : 0, end: 1),
              duration: motion(220),
              curve: Curves.easeOutCubic,
              builder: (_, value, child) => Opacity(
                opacity: value,
                child: Transform.translate(
                  offset: Offset(0, reduced ? 0 : 6 * (1 - value)),
                  child: child,
                ),
              ),
              child: _panel != _CalendarPanel.days
                  ? _chooser(rowHeight)
                  : Column(
                      children: [
                        SizedBox(
                          height: 22,
                          child: Row(
                            children: [
                              for (var i = 0; i < 7; i++)
                                Expanded(
                                  child: Center(
                                    child: Text(
                                      widthLabels[(firstWeekday + i) % 7],
                                      style: TextStyle(
                                        fontSize: 11,
                                        fontWeight: FontWeight.w500,
                                        color: _panelMuted,
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                        _monthStrip(rowHeight, firstWeekday),
                      ],
                    ),
            ),
            const SizedBox(height: 6),
            Wrap(
              alignment: WrapAlignment.center,
              spacing: 16,
              runSpacing: 4,
              children: [
                for (final status in widget.legend)
                  _legend(status.dot, status.label),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _chooser(double rowHeight) => SizedBox(
    height: rowHeight * 6 + 22,
    child: AnimatedSwitcher(
      duration: motion(220),
      switchInCurve: Curves.easeOutCubic,
      layoutBuilder: (current, previous) => Stack(
        children: [
          ...previous.map(
            (child) => ExcludeSemantics(child: IgnorePointer(child: child)),
          ),
          ?current,
        ],
      ),
      child: Column(
        key: ValueKey(
          'calendar-chooser-${_panel.name}-${_panel == _CalendarPanel.years ? _yearPage : _chooserYear}',
        ),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 4, bottom: 10),
            child: Text(
              _panel == _CalendarPanel.years
                  ? 'Jump to a year'
                  : 'Choose a month',
              style: TextStyle(fontSize: 12, color: _panelMuted),
            ),
          ),
          Expanded(
            child: GridView.builder(
              physics: const NeverScrollableScrollPhysics(),
              padding: const EdgeInsets.only(bottom: 6),
              gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                crossAxisCount: 3,
                crossAxisSpacing: 8,
                mainAxisSpacing: 8,
                mainAxisExtent: (rowHeight * 6 - 48) / 4,
              ),
              itemCount: 12,
              itemBuilder: (context, index) {
                final yearMode = _panel == _CalendarPanel.years;
                final value = yearMode ? _yearPage + index : index + 1;
                if (yearMode && value > 2100) return const SizedBox.shrink();
                final active = yearMode
                    ? value == _chooserYear
                    : _chooserYear == viewed.year && value == viewed.month;
                return Semantics(
                  selected: active,
                  child: TextButton(
                    key: ValueKey(
                      'calendar-${yearMode ? 'year' : 'month'}-$value',
                    ),
                    onPressed: () {
                      if (yearMode) {
                        setState(() {
                          _chooserYear = value;
                          _panel = _CalendarPanel.months;
                        });
                        _titleFocus.requestFocus();
                      } else {
                        setState(() => _panel = _CalendarPanel.days);
                        _showMonth(DateTime(_chooserYear, value));
                        _dayFocus.requestFocus();
                      }
                    },
                    style: TextButton.styleFrom(
                      backgroundColor: active
                          ? _panelAccent
                          : (_dark
                                ? const Color(0xFF35353D)
                                : CalendarTokens.background),
                      foregroundColor: active
                          ? (_dark ? CalendarTokens.ink : Colors.white)
                          : _panelInk,
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(14),
                      ),
                    ),
                    child: Text(
                      yearMode
                          ? '$value'
                          : DateFormat(
                              'MMM',
                            ).format(DateTime(_chooserYear, value)),
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
    ),
  );

  Widget _monthStrip(double rowHeight, int firstWeekday) => Focus(
    key: const ValueKey('calendar-day-grid'),
    focusNode: _dayFocus,
    onFocusChange: (_) => setState(() {}),
    child: LayoutBuilder(
      builder: (context, constraints) {
        final target = _monthIndex(viewed);
        final indices = <int>{
          _strip.value.floor(),
          _strip.value.ceil(),
          target,
          target - direction,
        }.where((index) => index >= 2020 * 12 && index <= 2100 * 12 + 11);
        // Keep day widgets out of the strip's animation callback: only the
        // small pane transforms repaint while the shared spring is running.
        final panes = {
          for (final index in indices)
            index: ExcludeSemantics(
              excluding: index != target,
              child: IgnorePointer(
                ignoring: index != target,
                child: _monthGrid(
                  _fromIndex(index),
                  rowHeight,
                  firstWeekday,
                  constraints.maxWidth,
                ),
              ),
            ),
        };
        return SizedBox(
          height: rowHeight * 6,
          child: ClipRect(
            child: AnimatedBuilder(
              animation: _strip,
              builder: (context, _) => Stack(
                children: [
                  for (final pane in panes.entries)
                    Transform.translate(
                      offset: Offset(
                        (pane.key - _strip.value) * (constraints.maxWidth + 16),
                        0,
                      ),
                      child: Opacity(
                        opacity:
                            1 -
                            math.min(1.0, (pane.key - _strip.value).abs()) * .6,
                        child: pane.value,
                      ),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    ),
  );

  Widget _monthGrid(
    DateTime page,
    double rowHeight,
    int firstWeekday,
    double width,
  ) {
    final count = DateUtils.getDaysInMonth(page.year, page.month);
    final offset = (page.weekday % 7 - firstWeekday + 7) % 7;
    final selectedHere =
        selected.year == page.year && selected.month == page.month;
    final cell = offset + selected.day - 1;
    final position = Offset(
      (cell % 7 + .5) * width / 7 - 15,
      (cell ~/ 7) * rowHeight + (rowHeight - 36) / 2,
    );
    return SizedBox(
      key: ValueKey('month-grid-${page.year}-${page.month}'),
      width: width,
      height: rowHeight * 6,
      child: Stack(
        children: [
          if (selectedHere)
            TweenAnimationBuilder<Offset>(
              key: const ValueKey('calendar-selection'),
              tween: Tween(begin: position, end: position),
              duration: reduced ? Duration.zero : ShiftMotion.navigation,
              curve: Curves.easeOutCubic,
              builder: (_, value, child) =>
                  Transform.translate(offset: value, child: child),
              child: IgnorePointer(
                child: Container(
                  width: 30,
                  height: 30,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: _panelAccent,
                  ),
                ),
              ),
            ),
          Column(
            children: [
              for (var row = 0; row < 6; row++)
                SizedBox(
                  height: rowHeight,
                  child: Row(
                    children: [
                      for (var col = 0; col < 7; col++)
                        Expanded(
                          child:
                              row * 7 + col - offset + 1 < 1 ||
                                  row * 7 + col - offset + 1 > count
                              ? const SizedBox.shrink()
                              : _date(
                                  DateTime(
                                    page.year,
                                    page.month,
                                    row * 7 + col - offset + 1,
                                  ),
                                ),
                        ),
                    ],
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _date(DateTime day) {
    final active = DateUtils.isSameDay(day, selected);
    final today = DateUtils.isSameDay(day, (widget.now ?? DateTime.now()));
    final statuses = scheduleEntriesOn(
      widget.entries,
      day,
    ).map((e) => e.status).toSet().take(3).toList();
    return Semantics(
      selected: active,
      button: true,
      onTap: () => _selectDay(day),
      label:
          '${DateFormat('EEEE d MMMM yyyy').format(day)}${today ? ', Today' : ''}${statuses.isEmpty ? '' : ', ${statuses.map((s) => s.label).join(', ')}'}',
      child: InkWell(
        key: ValueKey('calendar-day-${DateFormat('yyyy-MM-dd').format(day)}'),
        borderRadius: BorderRadius.circular(20),
        canRequestFocus: false,
        onTap: () => _selectDay(day),
        child: ExcludeSemantics(
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              AnimatedContainer(
                duration: motion(180),
                width: 30,
                height: 30,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: Colors.transparent,
                  border:
                      _dayFocus.hasFocus &&
                          FocusManager.instance.highlightMode ==
                              FocusHighlightMode.traditional &&
                          DateUtils.isSameDay(day, _focusedDay)
                      ? Border.all(color: CalendarTokens.ink, width: 1.5)
                      : today && !active
                      ? Border.all(color: CalendarTokens.mint)
                      : null,
                ),
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    '${day.day}',
                    maxLines: 1,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: active ? FontWeight.w700 : FontWeight.w400,
                      color: active
                          ? (_dark ? CalendarTokens.ink : Colors.white)
                          : _panelInk,
                    ),
                  ),
                ),
              ),
              SizedBox(
                height: 6,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    for (final status in statuses)
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 1.5),
                        child: _dot(
                          status.dot,
                          key: ValueKey('event-dot-${day.day}-${status.name}'),
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _legend(Color color, String label) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      _dot(color),
      const SizedBox(width: 5),
      Flexible(
        child: Text(
          label,
          style: const TextStyle(fontSize: 10, color: CalendarTokens.muted),
        ),
      ),
    ],
  );

  Widget _dayContent(List<ScheduleCalendarEntry> entries) {
    final statuses = entries.map((e) => e.status).toSet();
    final badge = statuses.length == 1 ? statuses.single.label : null;
    return Column(
      key: ValueKey('selected-day-${selected.toIso8601String()}'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        LayoutBuilder(
          builder: (context, constraints) {
            final heading = Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  DateFormat('EEEE, d MMMM').format(selected),
                  style: const TextStyle(
                    fontSize: 16,
                    height: 1.2,
                    fontWeight: FontWeight.w700,
                    color: CalendarTokens.ink,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  scheduleSummary(entries, noun: widget.recordNoun),
                  style: const TextStyle(
                    fontSize: 11,
                    color: CalendarTokens.muted,
                  ),
                ),
              ],
            );
            final chip = badge == null
                ? const SizedBox.shrink()
                : Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 9,
                      vertical: 5,
                    ),
                    decoration: const ShapeDecoration(
                      color: CalendarTokens.statusBackground,
                      shape: StadiumBorder(),
                    ),
                    child: Text(
                      '\u2022 $badge',
                      style: const TextStyle(
                        fontSize: 10,
                        fontWeight: FontWeight.w600,
                        color: CalendarTokens.green,
                      ),
                    ),
                  );
            if (constraints.maxWidth < 300 ||
                MediaQuery.textScalerOf(context).scale(14) > 18) {
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  heading,
                  if (badge != null) ...[const SizedBox(height: 6), chip],
                ],
              );
            }
            return Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(child: heading),
                const SizedBox(width: 8),
                chip,
              ],
            );
          },
        ),
        const SizedBox(height: 8),
        if (entries.isEmpty)
          Container(
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(20),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  widget.emptyTitle,
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                ),
                SizedBox(height: 6),
                Text(
                  widget.emptyMessage,
                  style: TextStyle(fontSize: 12, color: CalendarTokens.muted),
                ),
              ],
            ),
          )
        else
          for (final item in entries)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              key: ValueKey('schedule-entry-${item.id}'),
              child: item.builder(context),
            ),
      ],
    );
  }
}

Widget _dot(Color color, {Key? key}) => Container(
  key: key,
  width: 4,
  height: 4,
  decoration: BoxDecoration(color: color, shape: BoxShape.circle),
);

class _CalendarLoading extends StatelessWidget {
  const _CalendarLoading();
  @override
  Widget build(BuildContext context) => Semantics(
    label: 'Loading schedule',
    child: Column(
      children: [
        for (final height in [26.0, 112.0])
          Container(
            height: height,
            margin: const EdgeInsets.only(bottom: 10),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(20),
            ),
          ),
      ],
    ),
  );
}

import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import '../motion/shift_motion.dart';

const historyEase = Cubic(0.22, 1, 0.36, 1);

/// Calendar-day arithmetic deliberately ignores DST-length days.
@immutable
class HistoryPeriod {
  const HistoryPeriod(
    this.start,
    this.end, {
    this.wholeMonth = false,
    this.allDates = false,
  });
  factory HistoryPeriod.month(DateTime date) => HistoryPeriod(
    DateTime(date.year, date.month),
    DateTime(date.year, date.month + 1, 0),
    wholeMonth: true,
  );
  final DateTime start, end;
  factory HistoryPeriod.all() =>
      HistoryPeriod(DateTime(1970), DateTime(1970), allDates: true);
  final bool wholeMonth;
  final bool allDates;
  static DateTime day(DateTime d) => DateTime(d.year, d.month, d.day);
  static int inclusiveDays(DateTime a, DateTime b) =>
      DateTime.utc(
        b.year,
        b.month,
        b.day,
      ).difference(DateTime.utc(a.year, a.month, a.day)).inDays +
      1;
  bool contains(DateTime value) {
    if (allDates) return true;
    final d = day(value.toLocal());
    return !d.isBefore(start) && !d.isAfter(end);
  }

  String get label => allDates
      ? 'All dates'
      : wholeMonth
      ? DateFormat('MMMM yyyy').format(start)
      : '${DateFormat('d MMM').format(start)} \u2013 ${DateFormat('d MMM').format(end)}';
}

/// Native translation of Kokonut UI Stay Picker's pending selection interaction.
/// MIT attribution retained in the project's third-party notices.
class HistoryPeriodPicker extends StatefulWidget {
  const HistoryPeriodPicker({
    super.key,
    required this.period,
    this.today,
    this.allowAllDates = false,
  });
  final HistoryPeriod period;
  final bool allowAllDates;
  final DateTime? today;
  @override
  State<HistoryPeriodPicker> createState() => _HistoryPeriodPickerState();
}

class _HistoryPeriodPickerState extends State<HistoryPeriodPicker> {
  late DateTime _month = DateTime(
    (widget.period.allDates ? _today : widget.period.start).year,
    (widget.period.allDates ? _today : widget.period.start).month,
  );
  late bool _allDates = widget.period.allDates;
  late bool _wholeMonth = widget.period.wholeMonth;
  late DateTime? _start = _wholeMonth || _allDates ? null : widget.period.start;
  late DateTime? _end = _wholeMonth || _allDates ? null : widget.period.end;
  String? _note;
  int _direction = 1;
  final _monthAnchor = GlobalKey();
  final _yearAnchor = GlobalKey();
  bool get _staff => widget.allowAllDates;
  void _viewMonth(DateTime next) {
    _direction = next.isBefore(_month) ? -1 : 1;
    _month = next;
  }

  void _go(int delta) => setState(() {
    _viewMonth(DateTime(_month.year, _month.month + delta));
    if (_staff && _allDates) {
      _allDates = false;
      _wholeMonth = true;
    }
  });
  DateTime get _today => HistoryPeriod.day(widget.today ?? DateTime.now());
  void _choose(DateTime date) => setState(() {
    _allDates = false;
    _wholeMonth = false;
    _note = null;
    if (_start == null || _end != null || date.isBefore(_start!)) {
      _start = date;
      _end = null;
    } else if (HistoryPeriod.inclusiveDays(_start!, date) > 14) {
      _note = 'Choose up to 14 days, including the start and end dates.';
    } else {
      _end = date;
    }
  });
  void _setMonth(DateTime month) => setState(() {
    _allDates = false;
    _viewMonth(month);
    _wholeMonth = true;
    _start = null;
    _end = null;
    _note = null;
  });
  Future<void> _selectPeriod(bool years) async {
    if (_staff) {
      final anchor =
          (years ? _yearAnchor : _monthAnchor).currentContext!
                  .findRenderObject()
              as RenderBox;
      final origin = anchor.localToGlobal(Offset.zero);
      final size = MediaQuery.sizeOf(context);
      final picked = await showGeneralDialog<int>(
        context: context,
        barrierDismissible: true,
        barrierLabel: 'Close month and year selector',
        barrierColor: Colors.transparent,
        transitionDuration: ShiftMotion.reduced(context)
            ? Duration.zero
            : const Duration(milliseconds: 160),
        pageBuilder: (context, _, _) => SafeArea(
          child: Stack(
            children: [
              Positioned(
                left: 16,
                right: 16,
                top: math.min(
                  origin.dy +
                      anchor.size.height +
                      4 -
                      MediaQuery.paddingOf(context).top,
                  size.height * .45,
                ),
                child: _PeriodChoices(
                  years: years,
                  month: _month,
                  floating: true,
                ),
              ),
            ],
          ),
        ),
        transitionBuilder: (_, animation, _, child) {
          final t = historyEase.transform(animation.value);
          return Opacity(
            opacity: t,
            child: Transform.translate(
              offset: Offset(0, -4 * (1 - t)),
              child: child,
            ),
          );
        },
      );
      if (picked != null && mounted) {
        _setMonth(
          DateTime(years ? picked : _month.year, years ? _month.month : picked),
        );
      }
      return;
    }
    final picked = await showDialog<int>(
      context: context,
      animationStyle: ShiftMotion.reduced(context)
          ? AnimationStyle.noAnimation
          : const AnimationStyle(duration: Duration(milliseconds: 160)),
      builder: (context) => _PeriodChoices(years: years, month: _month),
    );
    if (picked != null && mounted) {
      _setMonth(
        DateTime(years ? picked : _month.year, years ? _month.month : picked),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final ink = _staff
        ? (dark ? const Color(0xFFEEEAF3) : const Color(0xFF222225))
        : (dark ? Colors.white : Colors.black);
    final surface = dark
        ? Color(_staff ? 0xFF242227 : 0xFF242327)
        : Colors.white;
    final selected = dark ? Colors.white : Colors.black;
    final selectedInk = dark ? Colors.black : Colors.white;
    final first = DateTime(_month.year, _month.month);
    final lead = first.weekday - 1;
    final days = DateTime(_month.year, _month.month + 1, 0).day;
    final thisMonth =
        _wholeMonth &&
        _month.year == _today.year &&
        _month.month == _today.month;
    final last14 =
        !_wholeMonth &&
        _start == DateTime(_today.year, _today.month, _today.day - 13) &&
        _end == _today;
    Widget preset(String title, bool active, VoidCallback action) => Semantics(
      selected: active,
      child: TextButton(
        style: TextButton.styleFrom(
          foregroundColor: active ? selectedInk : ink,
          backgroundColor: active ? selected : surface,
          side: BorderSide(color: ink.withValues(alpha: .12)),
          minimumSize: const Size(0, 44),
          animationDuration: ShiftMotion.reduced(context)
              ? Duration.zero
              : const Duration(milliseconds: 160),
          splashFactory: _staff ? NoSplash.splashFactory : null,
          shape: _staff
              ? RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))
              : null,
          textStyle: _staff
              ? Theme.of(context).textTheme.labelLarge?.copyWith(fontSize: 12)
              : null,
        ),
        onPressed: action,
        child: Text(title),
      ),
    );
    final valid = _allDates || _wholeMonth || (_start != null && _end != null);
    final content = SafeArea(
      top: !_staff,
      bottom: !_staff,
      child: SingleChildScrollView(
        padding: _staff
            ? const EdgeInsets.fromLTRB(16, 20, 16, 24)
            : const EdgeInsets.all(20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    'History period',
                    style: _staff
                        ? TextStyle(
                            fontSize: 24,
                            fontWeight: FontWeight.w500,
                            color: ink,
                          )
                        : Theme.of(context).textTheme.titleLarge,
                  ),
                ),
                IconButton(
                  onPressed: () => Navigator.pop(context),
                  style: _staff
                      ? IconButton.styleFrom(
                          backgroundColor: dark
                              ? const Color(0xFF3C3942)
                              : const Color(0xFFF3F3F5),
                          foregroundColor: ink,
                        )
                      : null,
                  icon: const Icon(Icons.close),
                  tooltip: 'Close date picker',
                ),
              ],
            ),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                preset(
                  'This month',
                  thisMonth,
                  () => _setMonth(DateTime(_today.year, _today.month)),
                ),
                preset(
                  'Last 14 days',
                  last14,
                  () => setState(() {
                    _allDates = false;
                    _wholeMonth = false;
                    _start = DateTime(
                      _today.year,
                      _today.month,
                      _today.day - 13,
                    );
                    _end = _today;
                    _month = DateTime(_today.year, _today.month);
                    _note = null;
                  }),
                ),
                if (widget.allowAllDates)
                  preset(
                    'All dates',
                    _allDates,
                    () => setState(() {
                      _allDates = true;
                      _wholeMonth = false;
                      _start = null;
                      _end = null;
                      _note = null;
                    }),
                  ),
                if (!_staff)
                  TextButton(
                    onPressed: () => setState(() {
                      _allDates = false;
                      _wholeMonth = false;
                      _start = null;
                      _end = null;
                      _note = null;
                    }),
                    child: const Text('Clear dates'),
                  ),
              ],
            ),
            const SizedBox(height: 16),
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              children: [
                TextButton(
                  key: _monthAnchor,
                  onPressed: () => _selectPeriod(false),
                  child: _trigger(DateFormat('MMMM').format(_month)),
                ),
                TextButton(
                  key: _yearAnchor,
                  onPressed: () => _selectPeriod(true),
                  child: _trigger('${_month.year}'),
                ),
                IconButton(
                  tooltip: 'Previous month',
                  onPressed: () => _go(-1),
                  icon: const Icon(Icons.chevron_left),
                ),
                IconButton(
                  tooltip: 'Next month',
                  onPressed: () => _go(1),
                  icon: const Icon(Icons.chevron_right),
                ),
              ],
            ),
            Row(
              children: [
                for (final day in ['M', 'T', 'W', 'T', 'F', 'S', 'S'])
                  Expanded(child: Center(child: Text(day))),
              ],
            ),
            const SizedBox(height: 8),
            if (_staff)
              _HistoryCalendar(
                month: _month,
                start: _start,
                end: _end,
                direction: _direction,
                onChoose: _choose,
                onRange: (from, to) => setState(() {
                  _allDates = false;
                  _wholeMonth = false;
                  _start = from;
                  _end = null;
                  if (to.isBefore(from)) {
                    _start = to;
                    _note = null;
                  } else if (HistoryPeriod.inclusiveDays(from, to) > 14) {
                    _note =
                        'Choose up to 14 days, including the start and end dates.';
                  } else {
                    _end = to;
                    _note = null;
                  }
                }),
              )
            else
              LayoutBuilder(
                builder: (context, constraints) {
                  final height =
                      44.0 *
                      MediaQuery.textScalerOf(context).scale(1).clamp(1, 1.5);
                  return Wrap(
                    children: List.generate(42, (index) {
                      final n = index - lead + 1;
                      if (n < 1 || n > days) {
                        return SizedBox(
                          width: constraints.maxWidth / 7,
                          height: height,
                        );
                      }
                      final d = DateTime(_month.year, _month.month, n);
                      final edge = d == _start || d == _end;
                      final inside =
                          _start != null &&
                          _end != null &&
                          !d.isBefore(_start!) &&
                          !d.isAfter(_end!);
                      return SizedBox(
                        width: constraints.maxWidth / 7,
                        height: height,
                        child: Semantics(
                          label: DateFormat('d MMMM yyyy').format(d),
                          selected: edge || inside,
                          child: TextButton(
                            style: TextButton.styleFrom(
                              padding: EdgeInsets.zero,
                              foregroundColor: edge ? selectedInk : ink,
                              backgroundColor: edge
                                  ? selected
                                  : inside
                                  ? ink.withValues(alpha: .08)
                                  : Colors.transparent,
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(
                                  edge ? 24 : 0,
                                ),
                              ),
                            ),
                            onPressed: () => _choose(d),
                            child: Text('$n'),
                          ),
                        ),
                      );
                    }),
                  );
                },
              ),
            const SizedBox(height: 12),
            Semantics(
              liveRegion: true,
              child: Text(
                _note ??
                    (_allDates
                        ? 'All history \u00b7 no date filter'
                        : _wholeMonth
                        ? 'Full month \u00b7 ${DateFormat('MMMM yyyy').format(_month)}'
                        : _start == null
                        ? 'Choose a start date. Select up to 14 days.'
                        : _end == null
                        ? 'From ${DateFormat('d MMM').format(_start!)}. Choose an end date.'
                        : '${DateFormat('d MMM').format(_start!)} \u2013 ${DateFormat('d MMM').format(_end!)} \u00b7 ${HistoryPeriod.inclusiveDays(_start!, _end!)} days'),
                style: TextStyle(
                  fontSize: _staff ? 12 : null,
                  height: _staff ? 1.6 : null,
                  color: _note != null
                      ? Theme.of(context).colorScheme.error
                      : _staff
                      ? (dark
                            ? const Color(0xFFB0AABA)
                            : const Color(0xFF6C6973))
                      : null,
                ),
              ),
            ),
            const SizedBox(height: 20),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.pop(context),
                    child: const Text('Cancel'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  flex: _staff ? 2 : 1,
                  child: FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: selected,
                      foregroundColor: selectedInk,
                    ),
                    onPressed: !valid
                        ? null
                        : () => Navigator.pop(
                            context,
                            _allDates
                                ? HistoryPeriod.all()
                                : _wholeMonth
                                ? HistoryPeriod.month(_month)
                                : HistoryPeriod(_start!, _end!),
                          ),
                    child: Text(
                      _allDates
                          ? 'Show all history'
                          : _wholeMonth
                          ? 'View month'
                          : 'Apply dates',
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
    if (!_staff) return content;
    final theme = Theme.of(context);
    return Theme(
      data: theme.copyWith(
        splashFactory: NoSplash.splashFactory,
        colorScheme: theme.colorScheme.copyWith(
          primary: ink,
          onPrimary: selectedInk,
          surface: surface,
          onSurface: ink,
        ),
        textTheme: theme.textTheme.apply(bodyColor: ink, displayColor: ink),
        textButtonTheme: TextButtonThemeData(
          style: TextButton.styleFrom(
            foregroundColor: ink,
            overlayColor: Colors.transparent,
          ),
        ),
        outlinedButtonTheme: OutlinedButtonThemeData(
          style: OutlinedButton.styleFrom(
            foregroundColor: ink,
            minimumSize: const Size(0, 48),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
            ),
          ),
        ),
        filledButtonTheme: FilledButtonThemeData(
          style: FilledButton.styleFrom(
            minimumSize: const Size(0, 48),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
            ),
          ),
        ),
      ),
      child: content,
    );
  }

  Widget _trigger(String text) => !_staff
      ? Text(text)
      : Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(text),
            const SizedBox(width: 4),
            const Icon(Icons.expand_more, size: 14),
          ],
        );
}

class _PeriodChoices extends StatefulWidget {
  const _PeriodChoices({
    required this.years,
    required this.month,
    this.floating = false,
  });
  final bool floating;
  final bool years;
  final DateTime month;
  @override
  State<_PeriodChoices> createState() => _PeriodChoicesState();
}

class _PeriodChoicesState extends State<_PeriodChoices> {
  late int _first = 2000 + ((widget.month.year - 2000) ~/ 12) * 12;
  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final content = SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  widget.years ? 'Choose year' : 'Choose month',
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
              IconButton(
                onPressed: () => Navigator.pop(context),
                icon: const Icon(Icons.close),
              ),
            ],
          ),
          if (widget.years)
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                IconButton(
                  onPressed: _first > 2000
                      ? () => setState(() => _first -= 12)
                      : null,
                  icon: const Icon(Icons.chevron_left),
                ),
                Text('$_first \u2013 ${_first + 11}'),
                IconButton(
                  onPressed: _first + 11 < 2100
                      ? () => setState(() => _first += 12)
                      : null,
                  icon: const Icon(Icons.chevron_right),
                ),
              ],
            ),
          LayoutBuilder(
            builder: (context, constraints) => Wrap(
              children: List.generate(12, (index) {
                final value = widget.years ? _first + index : index + 1;
                final active =
                    value ==
                    (widget.years ? widget.month.year : widget.month.month);
                return SizedBox(
                  width: constraints.maxWidth / 3,
                  child: Padding(
                    padding: const EdgeInsets.all(2),
                    child: TextButton(
                      style: TextButton.styleFrom(
                        backgroundColor: active
                            ? (widget.floating
                                  ? (dark
                                        ? const Color(0xFFE9E3F2)
                                        : const Color(0xFF111111))
                                  : Theme.of(
                                      context,
                                    ).colorScheme.inverseSurface)
                            : null,
                        foregroundColor: widget.floating
                            ? (active
                                  ? (dark
                                        ? const Color(0xFF242128)
                                        : Colors.white)
                                  : (dark
                                        ? const Color(0xFFEEEAF3)
                                        : const Color(0xFF222225)))
                            : active
                            ? Theme.of(context).colorScheme.onInverseSurface
                            : null,
                        minimumSize: const Size(0, 48),
                      ),
                      onPressed: widget.years && value > 2100
                          ? null
                          : () => Navigator.pop(context, value),
                      child: Text(
                        widget.years
                            ? '$value'
                            : DateFormat('MMM').format(DateTime(2000, value)),
                      ),
                    ),
                  ),
                );
              }),
            ),
          ),
        ],
      ),
    );
    if (!widget.floating) return Dialog(child: content);
    return Material(
      color: dark ? const Color(0xFF302C35) : Colors.white,
      elevation: 8,
      borderRadius: BorderRadius.circular(20),
      clipBehavior: Clip.antiAlias,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .5,
        ),
        child: content,
      ),
    );
  }
}

Future<HistoryPeriod?> pickHistoryPeriod(
  BuildContext context,
  HistoryPeriod period, {
  bool staff = false,
}) {
  if (staff) {
    return showGeneralDialog<HistoryPeriod>(
      context: context,
      barrierDismissible: true,
      barrierLabel: 'Close date picker',
      barrierColor: Colors.black.withValues(alpha: .6),
      transitionDuration: ShiftMotion.reduced(context)
          ? Duration.zero
          : const Duration(milliseconds: 240),
      pageBuilder: (context, _, _) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(8),
          child: Align(
            alignment: Alignment.bottomCenter,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Material(
                color: Theme.of(context).brightness == Brightness.dark
                    ? const Color(0xFF242227)
                    : Colors.white,
                elevation: 12,
                borderRadius: BorderRadius.circular(24),
                clipBehavior: Clip.antiAlias,
                child: HistoryPeriodPicker(period: period, allowAllDates: true),
              ),
            ),
          ),
        ),
      ),
      transitionBuilder: (_, animation, _, child) {
        final t = historyEase.transform(animation.value);
        return Opacity(
          opacity: t,
          child: Transform.translate(
            offset: Offset(0, 24 * (1 - t)),
            child: child,
          ),
        );
      },
    );
  }
  return showModalBottomSheet<HistoryPeriod>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    sheetAnimationStyle: ShiftMotion.reduced(context)
        ? AnimationStyle.noAnimation
        : const AnimationStyle(duration: Duration(milliseconds: 240)),
    builder: (_) => FractionallySizedBox(
      heightFactor: .9,
      child: HistoryPeriodPicker(period: period),
    ),
  );
}

/// Calendar numbers stay stationary while the range paints behind them.
/// Horizontal drags select immediately; long-press enables vertical range drags
/// so ordinary vertical gestures remain available to the enclosing sheet.
class _HistoryCalendar extends StatefulWidget {
  const _HistoryCalendar({
    required this.month,
    required this.start,
    required this.end,
    required this.direction,
    required this.onChoose,
    required this.onRange,
  });
  final DateTime month;
  final DateTime? start, end;
  final int direction;
  final ValueChanged<DateTime> onChoose;
  final void Function(DateTime, DateTime) onRange;
  @override
  State<_HistoryCalendar> createState() => _HistoryCalendarState();
}

class _HistoryCalendarState extends State<_HistoryCalendar> {
  DateTime? _dragFrom;
  DateTime? _preview;
  final _grid = GlobalKey();
  DateTime? _dayAt(Offset position, double width, double height) {
    if (position.dx < 0 ||
        position.dx >= width ||
        position.dy < 0 ||
        position.dy >= 6 * height) {
      return null;
    }
    final n =
        (position.dy / height).floor() * 7 +
        (position.dx / (width / 7)).floor() -
        widget.month.weekday +
        2;
    final days = DateTime(widget.month.year, widget.month.month + 1, 0).day;
    return n >= 1 && n <= days
        ? DateTime(widget.month.year, widget.month.month, n)
        : null;
  }

  @override
  void didUpdateWidget(covariant _HistoryCalendar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.month != oldWidget.month) {
      _dragFrom = null;
      _preview = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final reduced = ShiftMotion.reduced(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final ink = dark ? const Color(0xFFEEEAF3) : const Color(0xFF222225);
    final selected = dark ? const Color(0xFFE9E3F2) : const Color(0xFF111111);
    final rowHeight = math.max(
      44.0,
      MediaQuery.textScalerOf(context).scale(14) + 20,
    );
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth;
        final from = _dragFrom ?? widget.start;
        final to = _preview ?? widget.end;
        final lead = widget.month.weekday - 1;
        final days = DateTime(widget.month.year, widget.month.month + 1, 0).day;
        final firstDay =
            DateTime.utc(
              widget.month.year,
              widget.month.month,
            ).millisecondsSinceEpoch ~/
            Duration.millisecondsPerDay;
        double index(DateTime d) =>
            (DateTime.utc(d.year, d.month, d.day).millisecondsSinceEpoch ~/
                Duration.millisecondsPerDay) -
            firstDay +
            lead.toDouble();
        final valid =
            from != null &&
            to != null &&
            !to.isBefore(from) &&
            HistoryPeriod.inclusiveDays(from, to) <= 14;
        final startIndex = from == null ? 0.0 : index(from);
        final target = Rect.fromLTRB(
          startIndex,
          0,
          valid ? index(to) + 1 : startIndex,
          1,
        );
        void begin(Offset p) {
          final d = _dayAt(p, width, rowHeight);
          if (d != null) {
            setState(() {
              _dragFrom = d;
              _preview = d;
            });
          }
        }

        void move(Offset p) {
          final d = _dayAt(p, width, rowHeight);
          if (_dragFrom != null && d != null) setState(() => _preview = d);
        }

        void finish() {
          final a = _dragFrom, b = _preview;
          if (a != null && b != null) widget.onRange(a, b);
          setState(() {
            _dragFrom = null;
            _preview = null;
          });
        }

        final grid = SizedBox(
          key: ValueKey(widget.month),
          height: rowHeight * 6,
          width: width,
          child: Stack(
            children: [
              Positioned.fill(
                child: IgnorePointer(
                  child: TweenAnimationBuilder<Rect?>(
                    tween: RectTween(
                      begin: Rect.fromLTRB(startIndex, 0, startIndex, 1),
                      end: target,
                    ),
                    duration: reduced
                        ? Duration.zero
                        : const Duration(milliseconds: 280),
                    curve: historyEase,
                    builder: (_, rect, _) => CustomPaint(
                      painter: _HistoryRangePainter(
                        rect!,
                        lead: lead,
                        days: days,
                        rowHeight: rowHeight,
                        color: dark
                            ? const Color(0xFF3D3549)
                            : const Color(0xFFEEEBF5),
                      ),
                    ),
                  ),
                ),
              ),
              for (var n = 1; n <= days; n++)
                Positioned(
                  left: ((n + lead - 1) % 7) * width / 7,
                  top: ((n + lead - 1) ~/ 7) * rowHeight,
                  width: width / 7,
                  height: rowHeight,
                  child: Builder(
                    builder: (context) {
                      final d = DateTime(
                        widget.month.year,
                        widget.month.month,
                        n,
                      );
                      final edge = d == from || d == to;
                      final inRange =
                          valid && !d.isBefore(from) && !d.isAfter(to);
                      return Semantics(
                        label: DateFormat('d MMMM yyyy').format(d),
                        selected: edge || inRange,
                        child: TextButton(
                          onPressed: () => widget.onChoose(d),
                          style: TextButton.styleFrom(
                            padding: EdgeInsets.zero,
                            minimumSize: Size.zero,
                            splashFactory: NoSplash.splashFactory,
                            overlayColor: Colors.transparent,
                            foregroundColor: edge
                                ? (dark
                                      ? const Color(0xFF242128)
                                      : Colors.white)
                                : ink,
                          ),
                          child: Container(
                            alignment: Alignment.center,
                            width: math.min(40, width / 7),
                            height: math.min(40, width / 7),
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: edge ? selected : null,
                            ),
                            child: Text(
                              '$n',
                              style: const TextStyle(fontSize: 14),
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
            ],
          ),
        );
        return GestureDetector(
          key: _grid,
          behavior: HitTestBehavior.translucent,
          onHorizontalDragStart: (d) => begin(d.localPosition),
          onHorizontalDragUpdate: (d) => move(d.localPosition),
          onHorizontalDragEnd: (_) => finish(),
          onHorizontalDragCancel: () => setState(() {
            _dragFrom = null;
            _preview = null;
          }),
          onLongPressStart: (d) => begin(d.localPosition),
          onLongPressMoveUpdate: (d) => move(d.localPosition),
          onLongPressEnd: (_) => finish(),
          child: ClipRect(
            child: AnimatedSwitcher(
              duration: reduced
                  ? Duration.zero
                  : const Duration(milliseconds: 180),
              switchInCurve: historyEase,
              switchOutCurve: historyEase,
              layoutBuilder: (current, previous) => Stack(
                children: [
                  if (previous.isNotEmpty)
                    IgnorePointer(
                      child: ExcludeSemantics(child: previous.last),
                    ),
                  ?current,
                ],
              ),
              transitionBuilder: (child, animation) => AnimatedBuilder(
                animation: animation,
                child: child,
                builder: (_, child) {
                  final incoming = child!.key == ValueKey(widget.month);
                  return Opacity(
                    opacity: animation.value,
                    child: Transform.translate(
                      offset: Offset(
                        (1 - animation.value) *
                            16 *
                            widget.direction *
                            (incoming ? 1 : -1),
                        0,
                      ),
                      child: child,
                    ),
                  );
                },
              ),
              child: grid,
            ),
          ),
        );
      },
    );
  }
}

class _HistoryRangePainter extends CustomPainter {
  const _HistoryRangePainter(
    this.range, {
    required this.lead,
    required this.days,
    required this.rowHeight,
    required this.color,
  });
  final Rect range;
  final int lead, days;
  final double rowHeight;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    final a = math.max(range.left, lead.toDouble());
    final b = math.min(range.right, (lead + days).toDouble());
    if (b <= a) return;
    final cell = size.width / 7;
    for (var row = 0; row < 6; row++) {
      final left = math.max(a, row * 7.0), right = math.min(b, (row + 1) * 7.0);
      if (right <= left) continue;
      final rect = Rect.fromLTRB(
        (left - row * 7) * cell,
        row * rowHeight + 2,
        (right - row * 7) * cell,
        (row + 1) * rowHeight - 2,
      );
      final radius = Radius.circular(rowHeight / 2);
      canvas.drawRRect(
        RRect.fromRectAndCorners(
          rect,
          topLeft: left == range.left ? radius : Radius.zero,
          bottomLeft: left == range.left ? radius : Radius.zero,
          topRight: right == range.right ? radius : Radius.zero,
          bottomRight: right == range.right ? radius : Radius.zero,
        ),
        Paint()..color = color,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _HistoryRangePainter old) =>
      old.range != range ||
      old.color != color ||
      old.lead != lead ||
      old.days != days ||
      old.rowHeight != rowHeight;
}

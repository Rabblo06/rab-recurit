import 'package:flutter/cupertino.dart';
import 'availability_conflict.dart';
import 'send_shift_backend_support.dart';
import 'shift_assignment_draft.dart';
import '../../core/widgets/schedule_feedback.dart';
import '../../core/widgets/schedule_toast.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../../core/api/api_client.dart';
import '../../core/theme/schedule_tokens.dart';
import 'venue_manager_provider.dart';
import 'venue_manager_screens.dart';

const _labelColor = Color(0xFF64748B);
const _navy = Color(0xFF0F172A);

class SendShiftScreen extends StatefulWidget {
  const SendShiftScreen({
    super.key,
    this.initialStaff = const {},
    this.existingEvent,
    this.partyAndRoles = sendShiftPartyAndRolesEnabled,
  });
  final Map<String, DirectoryUser> initialStaff;
  final VenueEvent? existingEvent;

  /// Party name, per-person roles and "Add role" need backend support that
  /// is not on main yet; see [sendShiftPartyAndRolesEnabled].
  final bool partyAndRoles;
  @override
  State<SendShiftScreen> createState() => _SendShiftScreenState();
}

/// The picker count is derived from the draft. Backend requiredCount remains an
/// independent capacity concept; this mobile flow requests its selected team.
class _SendShiftScreenState extends State<SendShiftScreen> {
  final form = GlobalKey<FormState>();
  // Empty by default — a blank Break field means "use the venue's
  // configured default, or 30 minutes if the venue has none" (resolved
  // server-side, see SchedulingService.submitRequest); it is never
  // silently prefilled with a number the submitter didn't choose.
  final breaks = TextEditingController();
  final partyName = TextEditingController();
  final scroll = ScrollController();
  bool compactTitle = false;
  int availabilityGeneration = 0;
  final assignmentAvailability = <String, bool?>{};
  final draft = ShiftAssignmentDraft();
  Map<String, DirectoryUser> get selected => draft.selected;
  bool get partyAndRoles => widget.partyAndRoles;

  /// The party name is required only when the server can store it.
  bool get missingPartyName => partyAndRoles && partyName.text.trim().isEmpty;
  String? venueId, roleId, createdId, error;
  bool busy = false, uncertain = false, completed = false;
  DateTime date = DateUtils.dateOnly(
    DateTime.now().add(const Duration(days: 1)),
  );
  TimeOfDay start = const TimeOfDay(hour: 9, minute: 0),
      end = const TimeOfDay(hour: 17, minute: 0);
  bool get locked =>
      busy || createdId != null || uncertain || widget.existingEvent != null;
  DateTime get startsAt =>
      DateTime(date.year, date.month, date.day, start.hour, start.minute);
  DateTime get endsAt {
    final candidate = DateTime(
      date.year,
      date.month,
      date.day,
      end.hour,
      end.minute,
    );
    return candidate.isAfter(startsAt)
        ? candidate
        : DateTime(date.year, date.month, date.day + 1, end.hour, end.minute);
  }

  @override
  void initState() {
    super.initState();
    scroll.addListener(() {
      final compact = scroll.offset > 32;
      if (compact != compactTitle) setState(() => compactTitle = compact);
    });
    final e = widget.existingEvent;
    if (e != null) {
      createdId = e.id;
      venueId = e.json['venueId'] as String;
      roleId = e.json['jobRoleId'] as String;
      final defaultStart =
          DateTime.tryParse(
            e.json['defaultStartsAt']?.toString() ?? '',
          )?.toLocal() ??
          e.start;
      final defaultEnd =
          DateTime.tryParse(
            e.json['defaultEndsAt']?.toString() ?? '',
          )?.toLocal() ??
          e.end;
      date = DateUtils.dateOnly(defaultStart);
      start = TimeOfDay.fromDateTime(defaultStart);
      end = TimeOfDay.fromDateTime(defaultEnd);
      partyName.text = e.json['partyName'] as String? ?? '';
      breaks.text = '${e.json['breakMinutes'] ?? 0}';
    }
    draft.select(widget.initialStaff, startsAt, endsAt);
    // Staff chosen before this screen (Users quick action) have not been
    // checked against this shift's window yet.
    if (widget.initialStaff.isNotEmpty) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) refreshAssignmentAvailability();
      });
    }
  }

  @override
  void dispose() {
    breaks.dispose();
    partyName.dispose();
    scroll.dispose();

    super.dispose();
  }

  Future<DirectoryUser?> lookupAssignment(
    StaffAssignmentDraft assignment,
  ) async {
    final p = context.read<VenueManagerProvider>();
    var page = 1;
    DirectoryUser? current;
    while (current == null) {
      final result = await p.searchUsers(
        assignment.staff.name,
        page,
        startAt: assignment.startsAt.toUtc(),
        endAt: assignment.endsAt.toUtc(),
        excludeShiftId: createdId,
      );
      for (final user in result.users) {
        if (user.id == assignment.staff.id) current = user;
      }
      if (current != null ||
          result.users.isEmpty ||
          page * 30 >= result.total) {
        break;
      }
      page++;
    }
    return current;
  }

  Future<void> refreshAssignmentAvailability() async {
    final generation = ++availabilityGeneration;
    final assignments = draft.assignments.values.toList();
    final values = <String, bool?>{};
    try {
      for (final assignment in assignments) {
        final current = await lookupAssignment(assignment);
        values[assignment.staff.id] = current?.available;
      }
      if (mounted && generation == availabilityGeneration) {
        setState(() {
          assignmentAvailability
            ..clear()
            ..addAll(values);
        });
      }
    } catch (_) {
      // Unknown, not unavailable: nothing is blocked on a failed lookup (the
      // server still refuses a real booking conflict when the shift is sent).
      if (mounted && generation == availabilityGeneration) {
        setState(() {
          assignmentAvailability
            ..clear()
            ..addAll({for (final a in assignments) a.staff.id: null});
        });
      }
    }
  }

  /// The server-evaluated availability for [a]'s current window: the latest
  /// refresh for the selection, else what the picker returned. Null when
  /// unknown (never treated as unavailable).
  bool? knownAvailability(StaffAssignmentDraft a) =>
      assignmentAvailability.containsKey(a.staff.id)
      ? assignmentAvailability[a.staff.id]
      : a.staff.available;

  Future<void> chooseStaff() async {
    final result = await Navigator.of(context).push<Map<String, DirectoryUser>>(
      MaterialPageRoute(
        builder: (_) => VenueSelectStaffScreen(
          initialSelection: selected,
          staffWindows: {
            for (final entry in draft.assignments.entries)
              entry.key: (
                start: entry.value.startsAt.toUtc(),
                end: entry.value.endsAt.toUtc(),
              ),
          },
          startAt: startsAt.toUtc(),
          endAt: endsAt.toUtc(),
          excludeShiftId: createdId,
        ),
      ),
    );
    if (mounted && result != null) {
      setState(() => draft.select(result, startsAt, endsAt));
      refreshAssignmentAvailability();
    }
  }

  Future<TimeOfDay?> pickTime({
    required BuildContext context,
    required TimeOfDay initialTime,
  }) async {
    var pending = DateTime(2026, 1, 1, initialTime.hour, initialTime.minute);
    return showScheduleSheet<TimeOfDay>(
      context: context,
      backgroundColor: Theme.of(context).colorScheme.surface,
      animationStyle: MediaQuery.disableAnimationsOf(context)
          ? AnimationStyle.noAnimation
          : null,
      builder: (sheet) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox(
            height: 200,
            child: CupertinoDatePicker(
              mode: CupertinoDatePickerMode.time,
              use24hFormat: false,
              initialDateTime: pending,
              onDateTimeChanged: (value) => pending = value,
            ),
          ),
          Row(
            children: [
              Expanded(
                child: TextButton(
                  onPressed: () => Navigator.pop(sheet),
                  child: const Text('Cancel'),
                ),
              ),
              Expanded(
                child: FilledButton(
                  style: FilledButton.styleFrom(
                    backgroundColor: Colors.black,
                    foregroundColor: Colors.white,
                    minimumSize: const Size(44, 48),
                  ),
                  onPressed: () =>
                      Navigator.pop(sheet, TimeOfDay.fromDateTime(pending)),
                  child: const Text('Save'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Future<void> chooseRole([StaffAssignmentDraft? assignment]) async {
    final provider = context.read<VenueManagerProvider>();
    final roles = provider.jobRoles
        .where((r) => r['archivedAt'] == null)
        .toList();
    var pending = assignment == null ? roleId : assignment.roleOverride ?? '';
    final result = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      backgroundColor: Theme.of(context).colorScheme.surface,
      sheetAnimationStyle: MediaQuery.disableAnimationsOf(context)
          ? AnimationStyle.noAnimation
          : null,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (sheet) => StatefulBuilder(
        builder: (sheet, update) {
          final effective = pending == '' ? roleId : pending;
          final matches = roles.where((r) => r['id'] == effective);
          final name = matches.isEmpty ? null : matches.first['name'] as String;
          return SafeArea(
            top: false,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(
                    assignment == null ? 'Choose a role' : 'Staff shift role',
                    style: const TextStyle(
                      fontSize: 19,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (assignment != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 16),
                      child: Text(
                        assignment.staff.name,
                        style: const TextStyle(fontWeight: FontWeight.w600),
                      ),
                    ),
                  const SizedBox(height: 16),
                  Flexible(
                    child: SingleChildScrollView(
                      child: Column(
                        children: [
                          if (assignment != null)
                            roleOption(
                              sheet,
                              'Use shift role',
                              pending == '',
                              () => update(() => pending = ''),
                              subtitle: roleName(roleId) ?? 'Not selected yet',
                            ),
                          for (final role in roles)
                            roleOption(
                              sheet,
                              role['name'] as String,
                              pending == role['id'],
                              () =>
                                  update(() => pending = role['id'] as String),
                            ),
                          if (partyAndRoles &&
                              venueId != null &&
                              provider.allows('staffing_request.create'))
                            TextButton.icon(
                              icon: const Icon(Icons.add, size: 18),
                              label: const Text('Add role'),
                              onPressed: () async {
                                final role = await addRole(roles);
                                if (role != null && sheet.mounted) {
                                  update(() {
                                    roles.add(role);
                                    pending = role['id'] as String;
                                  });
                                }
                              },
                            ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 24),
                  FilledButton(
                    style: primaryStyle,
                    onPressed: name == null
                        ? null
                        : () => Navigator.pop(sheet, pending),
                    child: Text(name == null ? 'Choose a role' : 'Use $name'),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
    if (mounted && result != null) {
      setState(() {
        if (assignment == null) {
          roleId = result;
        } else {
          assignment.roleOverride = result.isEmpty ? null : result;
        }
      });
    }
  }

  String? roleName(String? id) {
    final roles = context.read<VenueManagerProvider>().jobRoles.where(
      (r) => r['id'] == id,
    );
    return roles.isEmpty ? null : roles.first['name'] as String;
  }

  ButtonStyle get primaryStyle => FilledButton.styleFrom(
    backgroundColor: Colors.black,
    foregroundColor: Colors.white,
    minimumSize: const Size(44, 48),
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
  );

  Widget roleOption(
    BuildContext sheet,
    String name,
    bool chosen,
    VoidCallback action, {
    String? subtitle,
  }) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Material(
      color: chosen
          ? Theme.of(sheet).colorScheme.surfaceContainerHighest
          : Theme.of(sheet).colorScheme.surface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(
          color: chosen
              ? Theme.of(sheet).colorScheme.onSurface
              : Theme.of(sheet).dividerColor.withValues(alpha: .3),
        ),
      ),
      child: ListTile(
        title: Text(name, style: const TextStyle(fontSize: 14)),
        subtitle: subtitle == null
            ? null
            : Text(subtitle, style: const TextStyle(fontSize: 12)),
        selected: chosen,
        trailing: Icon(
          chosen ? Icons.check_circle : Icons.radio_button_off,
          size: 20,
        ),
        onTap: action,
      ),
    ),
  );

  Future<Map<String, dynamic>?> addRole(
    List<Map<String, dynamic>> roles,
  ) async {
    var name = '', saving = false;
    String? failure;
    return showScheduleSheet<Map<String, dynamic>>(
      context: context,
      backgroundColor: Theme.of(context).colorScheme.surface,
      animationStyle: MediaQuery.disableAnimationsOf(context)
          ? AnimationStyle.noAnimation
          : null,
      builder: (sheet) => StatefulBuilder(
        builder: (sheet, update) => PopScope(
          canPop: !saving,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Text(
                'Add role',
                style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 16),
              TextField(
                autofocus: true,
                enabled: !saving,
                maxLength: 255,
                decoration: const InputDecoration(
                  labelText: 'Role name',
                  hintText: 'e.g. Bar supervisor',
                ),
                onChanged: (value) => update(() {
                  name = value;
                  failure = null;
                }),
              ),
              if (failure != null)
                Text(
                  failure!,
                  style: TextStyle(color: Theme.of(sheet).colorScheme.error),
                ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: saving ? null : () => Navigator.pop(sheet),
                      child: const Text('Back'),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: FilledButton(
                      style: primaryStyle,
                      onPressed: saving || name.trim().isEmpty
                          ? null
                          : () async {
                              final clean = name.trim();
                              if (roles.any(
                                (r) =>
                                    (r['name'] as String)
                                        .trim()
                                        .toLowerCase() ==
                                    clean.toLowerCase(),
                              )) {
                                update(
                                  () => failure =
                                      'A role with this name already exists.',
                                );
                                return;
                              }
                              update(() {
                                saving = true;
                                failure = null;
                              });
                              try {
                                final provider = context
                                    .read<VenueManagerProvider>();
                                final value = Map<String, dynamic>.from(
                                  await provider.api.post(
                                        '/shifts/request/roles',
                                        body: {
                                          'venueId': venueId,
                                          'name': clean,
                                        },
                                      )
                                      as Map,
                                );
                                provider.jobRoles.add(value);
                                if (sheet.mounted) Navigator.pop(sheet, value);
                              } catch (e) {
                                if (sheet.mounted) {
                                  update(() {
                                    saving = false;
                                    failure = userMessageFor(
                                      e,
                                      fallback:
                                          'Could not create the role. Please try again.',
                                    );
                                  });
                                }
                              }
                            },
                      child: Text(saving ? 'Saving...' : 'Add role'),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> chooseBreak() async {
    var pending = draftBreak.clamp(0, 120);
    final controller = FixedExtentScrollController(initialItem: pending);
    final result = await showScheduleSheet<int>(
      context: context,
      backgroundColor: Theme.of(context).colorScheme.surface,
      animationStyle: MediaQuery.disableAnimationsOf(context)
          ? AnimationStyle.noAnimation
          : null,
      builder: (sheet) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Text(
            'Break duration',
            style: TextStyle(fontSize: 19, fontWeight: FontWeight.w700),
          ),
          SizedBox(
            height: 180,
            child: CupertinoPicker(
              scrollController: controller,
              itemExtent: 44,
              onSelectedItemChanged: (value) => pending = value,
              children: [
                for (var i = 0; i <= 120; i++)
                  Center(child: Text('$i minutes')),
              ],
            ),
          ),
          Row(
            children: [
              Expanded(
                child: TextButton(
                  onPressed: () => Navigator.pop(sheet),
                  child: const Text('Cancel'),
                ),
              ),
              Expanded(
                child: FilledButton(
                  style: FilledButton.styleFrom(
                    backgroundColor: Colors.black,
                    foregroundColor: Colors.white,
                    minimumSize: const Size(44, 48),
                  ),
                  onPressed: () => Navigator.pop(sheet, pending),
                  child: const Text('Save'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
    controller.dispose();
    if (mounted && result != null) {
      setState(() => breaks.text = result.toString());
    }
  }

  Future<void> chooseTime(bool first) async {
    final result = await pickTime(
      context: context,
      initialTime: first ? start : end,
    );
    if (mounted && result != null) {
      setState(() {
        if (first) {
          start = result;
        } else {
          end = result;
        }
        draft.parentChanged(startsAt, endsAt);
      });
      refreshAssignmentAvailability();
    }
  }

  int get draftBreak {
    if (breaks.text.trim().isNotEmpty) {
      return int.tryParse(breaks.text.trim()) ?? -1;
    }
    final venues = context.read<VenueManagerProvider>().venues;
    final matching = venues.where((v) => v['id'] == venueId);
    return matching.isEmpty
        ? 30
        : (matching.first['defaultBreakMinutes'] as int? ?? 30);
  }

  bool get invalidAssignments => draft.assignments.values.any(
    (a) => !a.valid(startsAt, endsAt, draftBreak),
  );
  String timeLabel(DateTime time) => DateFormat('h:mm a').format(time);

  Future<void> editAssignment(StaffAssignmentDraft assignment) async {
    var from = assignment.startsAt, to = assignment.endsAt;
    var editingStart = true;
    final saved = await showScheduleSheet<bool>(
      context: context,
      backgroundColor: Theme.of(context).colorScheme.surface,
      animationStyle: MediaQuery.disableAnimationsOf(context)
          ? AnimationStyle.noAnimation
          : null,
      builder: (sheet) => StatefulBuilder(
        builder: (sheet, update) {
          final valid = StaffAssignmentDraft(
            assignment.staff,
            from,
            to,
            breakMinutes: assignment.breakMinutes,
          ).valid(startsAt, endsAt, draftBreak);
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Center(
                child: Text(
                  'Staff shift time',
                  style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
                ),
              ),
              const Divider(height: 28),
              Text(
                assignment.staff.name,
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
              Text(
                roleName(assignment.effectiveRole(roleId)) ??
                    'Role not selected',
                style: const TextStyle(fontSize: 12, color: _labelColor),
              ),
              const SizedBox(height: 16),
              Row(
                children: [
                  for (final first in [true, false])
                    Expanded(
                      child: Padding(
                        padding: EdgeInsets.only(right: first ? 8 : 0),
                        child: OutlinedButton(
                          style: OutlinedButton.styleFrom(
                            backgroundColor: editingStart == first
                                ? _navy
                                : null,
                            foregroundColor: editingStart == first
                                ? Colors.white
                                : Theme.of(sheet).colorScheme.onSurface,
                            minimumSize: const Size(44, 56),
                          ),
                          onPressed: () => update(() => editingStart = first),
                          child: Column(
                            children: [
                              Text(
                                first ? 'Start time' : 'End time',
                                style: const TextStyle(fontSize: 12),
                              ),
                              Text(
                                timeLabel(first ? from : to),
                                style: const TextStyle(
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                ],
              ),
              SizedBox(
                height: 180,
                child: CupertinoDatePicker(
                  key: ValueKey(editingStart),
                  mode: CupertinoDatePickerMode.time,
                  use24hFormat: false,
                  initialDateTime: editingStart ? from : to,
                  onDateTimeChanged: (value) => update(() {
                    if (editingStart) {
                      from = DateTime(
                        startsAt.year,
                        startsAt.month,
                        startsAt.day,
                        value.hour,
                        value.minute,
                      );
                    } else {
                      to = DateTime(
                        startsAt.year,
                        startsAt.month,
                        startsAt.day,
                        value.hour,
                        value.minute,
                      );
                    }
                    to = DateTime(
                      from.year,
                      from.month,
                      from.day,
                      to.hour,
                      to.minute,
                    );
                    if (!to.isAfter(from)) {
                      to = DateTime(
                        from.year,
                        from.month,
                        from.day + 1,
                        to.hour,
                        to.minute,
                      );
                    }
                  }),
                ),
              ),
              if (!valid)
                const Text(
                  'Break must be shorter than the assignment.',
                  style: TextStyle(color: ScheduleTokens.errorText),
                ),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: () => Navigator.pop(sheet, false),
                      child: const Text('Cancel'),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      style: primaryStyle,
                      onPressed: valid
                          ? () => Navigator.pop(sheet, true)
                          : null,
                      child: const Text('Save'),
                    ),
                  ),
                ],
              ),
            ],
          );
        },
      ),
    );
    if (saved == true && mounted) {
      setState(() {
        assignment.customised =
            assignment.customised ||
            from != assignment.startsAt ||
            to != assignment.endsAt;
        assignment.startsAt = from;
        assignment.endsAt = to;
      });
      refreshAssignmentAvailability();
    }
  }

  Widget assignmentCard(StaffAssignmentDraft assignment) {
    final effective = roleName(assignment.effectiveRole(roleId));
    final role = OutlinedButton(
      style: OutlinedButton.styleFrom(
        backgroundColor: _cardSurface,
        foregroundColor: _formInk,
        surfaceTintColor: Colors.transparent,
        side: BorderSide.none,
        minimumSize: const Size(44, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      onPressed: busy || completed || uncertain
          ? null
          : () => chooseRole(assignment),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: Text(
              effective ?? 'Select role',
              style: const TextStyle(fontSize: 12),
            ),
          ),
          const Icon(Icons.keyboard_arrow_down, size: 16),
        ],
      ),
    );
    final time = OutlinedButton(
      style: OutlinedButton.styleFrom(
        foregroundColor: _formInk,
        minimumSize: const Size(44, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      onPressed: busy || completed || uncertain
          ? null
          : () => editAssignment(assignment),
      child: Wrap(
        alignment: WrapAlignment.center,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 5,
        children: [
          const Icon(Icons.edit_outlined, size: 15),
          Text(
            '${timeLabel(assignment.startsAt)} - ${timeLabel(assignment.endsAt)}',
            style: const TextStyle(fontSize: 11),
          ),
        ],
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            CircleAvatar(
              radius: 15,
              child: Text(
                initials(assignment.staff.name),
                style: const TextStyle(fontSize: 10),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                assignment.staff.name,
                style: const TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 8),
        if (!partyAndRoles)
          time
        else
          LayoutBuilder(
            builder: (context, constraints) =>
                constraints.maxWidth < 285 ||
                    MediaQuery.textScalerOf(context).scale(1) > 1.3
                ? Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [role, const SizedBox(height: 8), time],
                  )
                : Row(
                    children: [
                      Expanded(flex: 4, child: role),
                      const SizedBox(width: 8),
                      Expanded(flex: 6, child: time),
                    ],
                  ),
          ),
        if (assignmentAvailability[assignment.staff.id] == false)
          const Text(
            'Not available',
            style: TextStyle(color: ScheduleTokens.errorText, fontSize: 12),
          ),
      ],
    );
  }

  Future<void> send({
    List<Map<String, dynamic>>? acknowledgedAvailabilityConflicts,
  }) async {
    if (busy ||
        completed ||
        uncertain ||
        invalidAssignments ||
        missingPartyName ||
        draft.assignments.values.any((a) => a.effectiveRole(roleId) == null)) {
      return;
    }
    final p = context.read<VenueManagerProvider>();
    // BUG-022: a 403 elsewhere while this sends closes the screen; nothing
    // after the send (refresh, success sheet, toast, pop) runs behind it.
    final losses = p.permissionLosses;
    if (!form.currentState!.validate()) return;
    if (selected.isEmpty) {
      setState(() => error = 'Select at least one staff member.');
      return;
    }
    if (p.loading || p.error != null) return;
    if (!p.allows('staffing_request.create')) {
      setState(
        () => error =
            'Your account does not have permission to submit shift requests.',
      );
      return;
    }
    // An empty Break field means "use the server-resolved default" — there
    // is nothing to sanity-check client-side until that default is known,
    // so this guard only applies once the submitter has typed a value.
    final breakOverride = breaks.text.trim().isEmpty
        ? null
        : int.parse(breaks.text.trim());
    if (breakOverride != null &&
        breakOverride >= endsAt.difference(startsAt).inMinutes) {
      setState(() => error = 'Break must be shorter than the shift.');
      return;
    }
    // Hard booking conflict: the directory's `available: false` is the
    // server's own check for a confirmed, overlapping assignment in this
    // person's window (AvailabilityService.findBusyStaffIds). The server
    // refuses those even with an acknowledgement, so they stop here, using
    // the availability already loaded for the current selection and times
    // (no extra request per Send). Unknown availability never blocks: the
    // server decides. Declared-day (soft) conflicts are not blocked here;
    // they come back as a 409 STAFF_AVAILABILITY_CONFLICT and are
    // acknowledged in the sheet below.
    final hard = draft.assignments.values
        .where((a) => knownAvailability(a) == false)
        .firstOrNull;
    if (hard != null) {
      final review = await showScheduleSheet<bool>(
        context: context,
        backgroundColor: Theme.of(context).colorScheme.surface,
        animationStyle: MediaQuery.disableAnimationsOf(context)
            ? AnimationStyle.noAnimation
            : null,
        builder: (sheet) => Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Icon(
              Icons.warning_amber_rounded,
              color: Colors.amber,
              size: 32,
            ),
            const Text(
              'Staff not available',
              style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700),
            ),
            Text(
              '${hard.staff.name} is not available for this shift. Review your staff selection to continue.',
            ),
            TextButton(
              onPressed: () => Navigator.pop(sheet, false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              style: FilledButton.styleFrom(
                backgroundColor: Colors.black,
                foregroundColor: Colors.white,
                minimumSize: const Size(44, 48),
              ),
              onPressed: () => Navigator.pop(sheet, true),
              child: const Text('Review selection'),
            ),
          ],
        ),
      );
      if (mounted && review == true) await chooseStaff();
      return;
    }
    setState(() {
      busy = true;
      error = null;
    });
    var mutationStarted = false;
    try {
      final dynamic response;
      if (createdId == null) {
        mutationStarted = true;
        final request = await p.api.post(
          '/shifts/request',
          body: {
            'venueId': venueId,
            if (partyAndRoles) 'partyName': partyName.text.trim(),
            'jobRoleId': roleId,
            'startsAt': startsAt.toUtc().toIso8601String(),
            'endsAt': endsAt.toUtc().toIso8601String(),
            'breakMinutes': ?breakOverride,
            'staffRequired': selected.length,
            'staffProfileIds': selected.keys.toList(),
            'staffAssignments': draft.assignments.values
                .map(
                  (a) =>
                      a.toJson(defaultRole: roleId, includeRole: partyAndRoles),
                )
                .toList(),
            'acknowledgedAvailabilityConflicts':
                ?acknowledgedAvailabilityConflicts,
          },
        );
        createdId = request['id'] as String;
        completed = true;
        if (p.permissionLosses == losses) await p.refresh();
        if (!mounted || p.permissionLosses != losses) return;
        setState(() => busy = false);
        await showScheduleSheet<void>(
          context: context,
          backgroundColor: Theme.of(context).colorScheme.surface,
          animationStyle: MediaQuery.disableAnimationsOf(context)
              ? AnimationStyle.noAnimation
              : null,
          isDismissible: false,
          enableDrag: false,
          builder: (sheet) => Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const CircleAvatar(
                radius: 24,
                backgroundColor: Color(0xFFE6F5ED),
                child: Icon(Icons.check, color: Color(0xFF159A64)),
              ),
              const SizedBox(height: 16),
              const Text(
                'Shift submitted successfully',
                textAlign: TextAlign.center,
                style: TextStyle(
                  fontSize: 20,
                  fontWeight: FontWeight.w700,
                  color: _navy,
                ),
              ),
              const SizedBox(height: 8),
              const Text(
                'Your staffing request has been sent for manager approval.\nYou can track its status from your shifts.',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: ScheduleTokens.successText,
                  height: 1.5,
                ),
              ),
              const SizedBox(height: 20),
              SizedBox(
                width: double.infinity,
                child: FilledButton(
                  style: FilledButton.styleFrom(
                    backgroundColor: _navy,
                    minimumSize: const Size(0, 48),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(12),
                    ),
                  ),
                  onPressed: () => Navigator.pop(sheet),
                  child: const Text('Done'),
                ),
              ),
            ],
          ),
        );
        // Not if a 403 meanwhile closed this screen: never pop the tab's root.
        if (mounted && (ModalRoute.of(context)?.isCurrent ?? false)) {
          Navigator.pop(context, createdId);
        }
        return;
      } else {
        mutationStarted = true;
        response = await p.api.post(
          '/shifts/$createdId/offers/bulk',
          body: {
            'staffProfileIds': selected.keys.toList(),
            'staffAssignments': draft.assignments.values
                .map((a) => a.toJson(includeRole: partyAndRoles))
                .toList(),
            'acknowledgedAvailabilityConflicts':
                ?acknowledgedAvailabilityConflicts,
          },
        );
      }
      final results = (response['results'] as List)
          .cast<Map<String, dynamic>>();
      final failures = results.where((r) => r['ok'] != true).toList();
      final success = results.length - failures.length;
      for (final result in results.where((r) => r['ok'] == true)) {
        draft.assignments.remove(result['staffProfileId']);
      }
      completed = failures.isEmpty;
      if (p.permissionLosses == losses) await p.refresh();
      if (!mounted || p.permissionLosses != losses) return;
      setState(() => busy = false);
      if (completed) {
        // Full success is a transient result; the screen closes with it.
        ScheduleToast.show(
          context,
          'Shift offers sent. Staff acceptance still requires Manager confirmation.',
          kind: ScheduleMessageKind.success,
        );
        if (ModalRoute.of(context)?.isCurrent ?? false) {
          Navigator.pop(context, createdId);
        }
      } else {
        // A partial failure lists each recipient's reason: it stays a sheet
        // the manager reads and closes, not a timed message.
        await showScheduleMessageSheet(
          context: context,
          title: '$success offers sent',
          kind: ScheduleMessageKind.warning,
          message: [
            'Staff acceptance still requires Manager confirmation.',
            for (final f in failures)
              '${selected[f['staffProfileId']]?.name ?? 'Staff member'}: ${_recipientReason(f['message'])}',
          ].join('\n\n'),
        );
        if (!mounted) return;
        setState(
          () => error =
              'Some offers failed. Retry sends only the remaining recipients to this same shift.',
        );
      }
    } catch (e) {
      if (!mounted) return;
      // Staff availability warning: a definite 409 — nothing was created. Cancel leaves the form as it was;
      // "Submit anyway" resubmits once with the exact dates acknowledged (a Manager still approves it).
      final conflict = AvailabilityConflict.fromError(e);
      if (conflict != null) {
        setState(() => busy = false);
        final proceed = await confirmAvailabilityConflict(context, conflict);
        if (proceed && mounted) {
          await send(
            acknowledgedAvailabilityConflicts: conflict.acknowledgements,
          );
        }
        return;
      }
      // This API has no idempotency key. Do not blindly repeat an ambiguous
      // create request after a lost response and risk creating a second shift.
      if (mutationStarted &&
          createdId == null &&
          (e is! ApiException || e.statusCode >= 500)) {
        uncertain = true;
      }
      setState(
        () => error = uncertain
            ? 'The send result could not be confirmed. Check Sent Shifts before creating another shift.'
            : userMessageFor(
                e,
                fallback: 'Unable to send offers. Please try again.',
              ),
      );
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  bool get _darkForm => Theme.of(context).brightness == Brightness.dark;
  Color get _cardSurface => _darkForm
      ? Theme.of(context).colorScheme.surfaceContainerHigh
      : Colors.white;
  Color get _cardBorder => _darkForm
      ? Theme.of(context).colorScheme.outlineVariant
      : const Color(0xFFE4E5EB);
  Color get _formInk => _darkForm
      ? Theme.of(context).colorScheme.onSurface
      : const Color(0xFF17202A);
  Color get _formLabel => _darkForm
      ? Theme.of(context).colorScheme.onSurfaceVariant
      : const Color(0xFF65758B);
  Color get _formDivider => _darkForm
      ? Theme.of(context).colorScheme.outlineVariant
      : const Color(0xFFECECF1);

  Widget panel(List<Widget> children) => Material(
    color: _cardSurface,
    surfaceTintColor: Colors.transparent,
    shape: RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(18),
      side: BorderSide(color: _cardBorder, width: 1),
    ),
    child: Padding(
      padding: const EdgeInsets.all(8),
      child: DefaultTextStyle.merge(
        style: TextStyle(color: _formInk),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: children,
        ),
      ),
    ),
  );

  Widget pair(Widget left, Widget right) => Row(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Expanded(child: left),
      const SizedBox(width: 10),
      Expanded(child: right),
    ],
  );

  /// A compact, non-native-looking button styled like the rest of the form's
  /// fields (thin border, small chevron) — used for Date/Start/End so they
  /// read as fields, not pill-shaped OutlinedButtons.
  Widget fieldButton({
    String? eyebrow,
    required IconData icon,
    required String label,
    required VoidCallback? onPressed,
  }) => ConstrainedBox(
    constraints: const BoxConstraints(minHeight: 48),
    child: Material(
      color: _cardSurface,
      surfaceTintColor: Colors.transparent,
      borderRadius: BorderRadius.circular(ScheduleTokens.fieldRadius),
      child: InkWell(
        borderRadius: BorderRadius.circular(ScheduleTokens.fieldRadius),
        onTap: onPressed,
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(ScheduleTokens.fieldRadius),
          ),
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
          child: Row(
            children: [
              Icon(icon, size: 16, color: _formLabel),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (eyebrow != null)
                      Text(
                        eyebrow,
                        style: TextStyle(fontSize: 11, color: _formLabel),
                      ),
                    Text(
                      label,
                      style: TextStyle(fontSize: 14, color: _formInk),
                    ),
                  ],
                ),
              ),
              Icon(
                Icons.keyboard_arrow_down_rounded,
                size: 18,
                color: _formLabel.withValues(alpha: onPressed == null ? .4 : 1),
              ),
            ],
          ),
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final p = context.watch<VenueManagerProvider>();
    if (venueId == null && p.venues.length == 1) {
      venueId = p.venues.single['id'] as String;
    }
    return PopScope(
      canPop: !busy,
      child: Scaffold(
        backgroundColor: _darkForm
            ? Theme.of(context).scaffoldBackgroundColor
            : const Color(0xFFF6F6FA),
        body: SafeArea(
          bottom: false,
          child: p.loading || p.error != null
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(ScheduleTokens.homeInset),
                    child: p.loading
                        ? const CircularProgressIndicator()
                        : ScheduleMessageCard(
                            title: 'Could not refresh staffing access',
                            message: p.error,
                            kind: ScheduleMessageKind.error,
                            actionLabel: 'Retry',
                            onAction: p.refresh,
                          ),
                  ),
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(10, 6, 18, 4),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          IconButton(
                            tooltip: 'Back',
                            onPressed: () => Navigator.maybePop(context),
                            style: IconButton.styleFrom(
                              backgroundColor: Theme.of(
                                context,
                              ).colorScheme.surface,
                              side: BorderSide(
                                color: Theme.of(
                                  context,
                                ).dividerColor.withValues(alpha: .2),
                              ),
                            ),
                            icon: const Icon(Icons.chevron_left, size: 20),
                            color: Theme.of(context).colorScheme.onSurface,
                          ),
                          const SizedBox(width: 2),
                          Expanded(
                            child: SizedBox(
                              height: 48,
                              child: AnimatedOpacity(
                                opacity: compactTitle ? 1 : 0,
                                duration:
                                    MediaQuery.disableAnimationsOf(context)
                                    ? Duration.zero
                                    : const Duration(milliseconds: 180),
                                child: const Center(
                                  child: Text(
                                    'Send Shift',
                                    style: TextStyle(
                                      fontSize: 16,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                          const SizedBox(width: 48),
                          if (!p.allows('staffing_request.create'))
                            const Tooltip(
                              triggerMode: TooltipTriggerMode.tap,
                              message:
                                  'Your account does not have permission to submit shift requests.',
                              child: SizedBox(
                                width: 40,
                                height: 48,
                                child: Icon(
                                  Icons.info_outline,
                                  size: 18,
                                  color: _labelColor,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    Expanded(
                      child: Form(
                        key: form,
                        child: ListView(
                          controller: scroll,
                          padding: const EdgeInsets.fromLTRB(18, 14, 18, 24),
                          children: [
                            const Padding(
                              padding: EdgeInsets.only(bottom: 20),
                              child: Text(
                                'Send Shift',
                                style: TextStyle(
                                  fontSize: 28,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            Text(
                              'Shift details',
                              style: TextStyle(
                                fontSize: 18,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const SizedBox(height: 8),
                            panel([
                              if (partyAndRoles) ...[
                                TextFormField(
                                  key: const ValueKey('send-party-name'),
                                  controller: partyName,
                                  enabled: !locked,
                                  maxLength: 200,
                                  style: TextStyle(
                                    fontSize: 16,
                                    color: _formInk,
                                    fontWeight: FontWeight.w400,
                                  ),
                                  decoration: InputDecoration(
                                    labelStyle: TextStyle(color: _formLabel),
                                    hintStyle: TextStyle(color: _formLabel),
                                    labelText: 'Party name',
                                    floatingLabelBehavior:
                                        FloatingLabelBehavior.always,
                                    hintText: 'e.g. Winter reception',
                                    counterText: '',
                                    border: InputBorder.none,
                                    enabledBorder: InputBorder.none,
                                    focusedBorder: UnderlineInputBorder(),
                                    filled: false,
                                    contentPadding: EdgeInsets.zero,
                                  ),
                                  onChanged: (_) => setState(() {}),
                                  validator: (value) =>
                                      value == null || value.trim().isEmpty
                                      ? 'Enter the party name'
                                      : null,
                                ),
                                Divider(
                                  height: 1,
                                  thickness: .5,
                                  color: _formDivider,
                                ),
                              ],
                              fieldButton(
                                eyebrow: 'Role',
                                icon: Icons.badge_outlined,
                                label:
                                    p.jobRoles
                                        .where((r) => r['id'] == roleId)
                                        .isEmpty
                                    ? 'Select role'
                                    : p.jobRoles.firstWhere(
                                            (r) => r['id'] == roleId,
                                          )['name']
                                          as String,
                                onPressed: locked ? null : chooseRole,
                              ),
                            ]),
                            if (venueId == null)
                              const Padding(
                                padding: EdgeInsets.only(top: 8),
                                child: Text(
                                  'A single assigned venue is required. Contact your manager to confirm your venue.',
                                ),
                              ),
                            const SizedBox(height: 20),
                            Text(
                              'Schedule',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const SizedBox(height: 8),
                            panel([
                              fieldButton(
                                eyebrow: 'Date',
                                icon: Icons.calendar_today_outlined,
                                label: DateFormat(
                                  'EEE d MMM yyyy',
                                ).format(date),
                                onPressed: locked
                                    ? null
                                    : () async {
                                        var pending = date;
                                        final value =
                                            await showScheduleSheet<DateTime>(
                                              context: context,
                                              backgroundColor: Theme.of(
                                                context,
                                              ).colorScheme.surface,
                                              animationStyle:
                                                  MediaQuery.disableAnimationsOf(
                                                    context,
                                                  )
                                                  ? AnimationStyle.noAnimation
                                                  : null,
                                              builder: (sheet) => Column(
                                                mainAxisSize: MainAxisSize.min,
                                                children: [
                                                  CalendarDatePicker(
                                                    initialDate: date,
                                                    firstDate: DateTime(2020),
                                                    lastDate: DateTime(2100),
                                                    onDateChanged: (value) =>
                                                        pending = value,
                                                  ),
                                                  Row(
                                                    children: [
                                                      Expanded(
                                                        child: TextButton(
                                                          onPressed: () =>
                                                              Navigator.pop(
                                                                sheet,
                                                              ),
                                                          child: Text('Cancel'),
                                                        ),
                                                      ),
                                                      Expanded(
                                                        child: FilledButton(
                                                          style:
                                                              FilledButton.styleFrom(
                                                                backgroundColor:
                                                                    Colors
                                                                        .black,
                                                                foregroundColor:
                                                                    Colors
                                                                        .white,
                                                                minimumSize:
                                                                    const Size(
                                                                      44,
                                                                      48,
                                                                    ),
                                                              ),
                                                          onPressed: () =>
                                                              Navigator.pop(
                                                                sheet,
                                                                pending,
                                                              ),
                                                          child: Text(
                                                            'Use date',
                                                          ),
                                                        ),
                                                      ),
                                                    ],
                                                  ),
                                                ],
                                              ),
                                            );
                                        if (mounted && value != null) {
                                          setState(() {
                                            date = value;
                                            draft.parentChanged(
                                              startsAt,
                                              endsAt,
                                            );
                                            refreshAssignmentAvailability();
                                          });
                                        }
                                      },
                              ),
                              Divider(
                                height: 1,
                                thickness: .5,
                                color: _formDivider,
                              ),
                              pair(
                                fieldButton(
                                  eyebrow: 'Start time',
                                  icon: Icons.schedule,
                                  label: timeLabel(startsAt),
                                  onPressed: locked
                                      ? null
                                      : () => chooseTime(true),
                                ),
                                fieldButton(
                                  eyebrow: 'End time',
                                  icon: Icons.schedule,
                                  label: timeLabel(endsAt),
                                  onPressed: locked
                                      ? null
                                      : () => chooseTime(false),
                                ),
                              ),
                              Divider(
                                height: 1,
                                thickness: .5,
                                color: _formDivider,
                              ),
                              fieldButton(
                                eyebrow: 'Break',
                                icon: Icons.timer_outlined,
                                label: breaks.text.isEmpty
                                    ? 'Default ($draftBreak minutes)'
                                    : '${breaks.text} minutes',
                                onPressed: locked ? null : chooseBreak,
                              ),
                            ]),
                            const SizedBox(height: 20),
                            Text(
                              'Staff assignment',
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const SizedBox(height: 8),
                            panel([
                              LayoutBuilder(
                                builder: (context, constraints) {
                                  final count = Row(
                                    children: [
                                      const Icon(
                                        Icons.groups_outlined,
                                        size: 22,
                                      ),
                                      const SizedBox(width: 10),
                                      Expanded(
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.start,
                                          children: [
                                            Text(
                                              'Staff required',
                                              style: TextStyle(
                                                fontSize: 11,
                                                color: _formLabel,
                                              ),
                                            ),
                                            Text(
                                              '${selected.length} selected',
                                              style: TextStyle(
                                                fontSize: 14,
                                                fontWeight: FontWeight.w600,
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ],
                                  );
                                  final select = FilledButton(
                                    style: primaryStyle,
                                    onPressed: busy || completed || uncertain
                                        ? null
                                        : chooseStaff,
                                    child: Text(
                                      'Select staff',
                                      style: TextStyle(fontSize: 13),
                                    ),
                                  );
                                  return MediaQuery.textScalerOf(
                                            context,
                                          ).scale(1) >
                                          1.4
                                      ? Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.stretch,
                                          children: [
                                            count,
                                            const SizedBox(height: 8),
                                            select,
                                          ],
                                        )
                                      : Row(
                                          children: [
                                            Expanded(child: count),
                                            const SizedBox(width: 10),
                                            select,
                                          ],
                                        );
                                },
                              ),
                            ]),
                            const SizedBox(height: 16),
                            Text(
                              'Selected staff',
                              style: TextStyle(fontSize: 13),
                            ),
                            const SizedBox(height: 10),
                            if (selected.isEmpty)
                              Text(
                                'Select staff to build your team.',
                                style: TextStyle(
                                  fontSize: 13,
                                  color: _formLabel,
                                ),
                              )
                            else
                              panel([
                                for (final assignment
                                    in draft.assignments.values) ...[
                                  if (assignment !=
                                      draft.assignments.values.first)
                                    Divider(
                                      height: 1,
                                      thickness: .5,
                                      color: _formDivider,
                                    ),
                                  assignmentCard(assignment),
                                ],
                              ]),
                            if (error != null)
                              Padding(
                                padding: const EdgeInsets.only(top: 16),
                                child: ScheduleMessageCard(
                                  title: error!,
                                  kind: ScheduleMessageKind.error,
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
        ),
        bottomNavigationBar: SafeArea(
          top: false,
          minimum: const EdgeInsets.only(bottom: 8),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(18, 8, 18, 8),
            child: FilledButton.icon(
              style: primaryStyle,
              label: Text(busy ? 'Sending...' : 'Send Shift Offer'),
              icon: const Icon(Icons.send_outlined, size: 18),
              onPressed:
                  busy ||
                      missingPartyName ||
                      venueId == null ||
                      draftBreak >= endsAt.difference(startsAt).inMinutes ||
                      roleId == null ||
                      selected.isEmpty ||
                      invalidAssignments ||
                      completed ||
                      uncertain ||
                      p.loading ||
                      p.error != null ||
                      !p.allows('staffing_request.create')
                  ? null
                  : send,
            ),
          ),
        ),
      ),
    );
  }
}

/// A per-recipient failure reason from the bulk-send result, only when it is
/// plain user-facing text (never an identifier or technical message).
String _recipientReason(Object? message) =>
    message is String && isUserFacingMessage(message)
    ? message.trim()
    : 'Could not send offer.';

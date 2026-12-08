import '../../core/widgets/crew_spinner.dart';
import '../../core/api/api_client.dart';
import '../../core/motion/shift_motion.dart';
import '../../core/widgets/schedule_feedback.dart';
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:provider/provider.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/widgets/schedule_nav_header.dart';
import 'send_shift_screen.dart';
import 'dart:math' as math;
import 'package:flutter/gestures.dart';
import 'venue_manager_provider.dart';
import 'venue_manager_screens.dart';
import 'venue_staff_profile.dart';

const employmentFilters = <String?, String>{
  null: 'All',
  'active': 'Active',
  'pending_compliance': 'Pending compliance',
  'inactive': 'Inactive',
  'suspended': 'Suspended',
};

const _rowBorder = Color(0xFFECEAE5);
const _checkboxOff = Color(0xFFC7CBD1);

/// Real, backend-derived Available/Not Available — never an internal
/// account-state label. Rendered only when the server evaluated a window
/// (`available` present); absent means "not evaluated", so no badge.
class _AvailabilityBadge extends StatelessWidget {
  const _AvailabilityBadge({required this.available});
  final bool available;
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
    decoration: BoxDecoration(
      color: available ? const Color(0xFFE7F6EC) : const Color(0xFFFDECEC),
      borderRadius: BorderRadius.circular(6),
    ),
    child: Text(
      available ? 'Available' : 'Not Available',
      style: TextStyle(
        fontSize: 9,
        fontWeight: FontWeight.w600,
        color: available ? const Color(0xFF1F8A4C) : const Color(0xFFC0392B),
      ),
    ),
  );
}

/// Send Shift's staff picker: the same single Users page, always selecting.
/// "Done" (or "Send Offer") pops with the selection; Back discards edits.
class VenueSelectStaffScreen extends StatelessWidget {
  const VenueSelectStaffScreen({
    super.key,
    required this.initialSelection,
    this.startAt,
    this.endAt,
    this.excludeShiftId,
    this.staffWindows = const {},
  });
  final Map<String, DirectoryUser> initialSelection;
  final DateTime? startAt, endAt;
  final String? excludeShiftId;
  final Map<String, ({DateTime start, DateTime end})> staffWindows;
  @override
  Widget build(BuildContext context) => VenueUsersScreen(
    picker: true,
    initialSelection: initialSelection,
    startAt: startAt,
    endAt: endAt,
    excludeShiftId: excludeShiftId,
    staffWindows: staffWindows,
  );
}

enum _QuickAction { favourite, emergency, sendOffer, viewProfile }

/// The ONE Users page in the Venue Manager app: only Staff the Initial
/// Manager assigned to this VM (`GET /staff/venue-directory`). There is no
/// discovery pool, and the VM can never add or remove team members.
class VenueUsersScreen extends StatefulWidget {
  const VenueUsersScreen({
    super.key,
    this.picker = false,
    this.initialSelection = const {},
    this.startAt,
    this.endAt,
    this.excludeShiftId,
    this.staffWindows = const {},
  });

  /// Opened from Send Shift: always selecting; the selection is returned.
  final bool picker;
  final Map<String, DirectoryUser> initialSelection;

  /// The real shift window (picker only). From My Space there is no shift
  /// in mind, so the server is asked for a real "busy right now" signal
  /// (a minimal now→now+1min window) instead.
  final DateTime? startAt, endAt;
  final String? excludeShiftId;
  final Map<String, ({DateTime start, DateTime end})> staffWindows;
  @override
  State<VenueUsersScreen> createState() => _VenueUsersScreenState();
}

class _VenueUsersScreenState extends State<VenueUsersScreen> {
  final search = TextEditingController();
  Timer? debounce;
  late final selected = Map<String, DirectoryUser>.of(widget.initialSelection);
  late bool selecting = widget.picker;
  List<DirectoryUser> users = [];
  int page = 1, total = 0, generation = 0;
  bool loading = true, quickOpen = false;
  Object? loadError;
  String? status, tag;
  DateTime? scope;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final p = context.watch<VenueManagerProvider>();
    if (!p.loading && p.updatedAt != scope) {
      scope = p.updatedAt;
      users = [];
      loading = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) load();
      });
    }
  }

  @override
  void dispose() {
    generation++;
    debounce?.cancel();
    search.dispose();
    super.dispose();
  }

  Future<void> load({bool more = false}) async {
    final stamp = ++generation;
    setState(() {
      loading = true;
      loadError = null;
      if (!more) {
        page = 1;
        users = [];
      }
    });
    final now = DateTime.now();
    final provider = context.read<VenueManagerProvider>();
    try {
      final result = await provider.searchUsers(
        search.text.trim(),
        more ? page + 1 : 1,
        status: status,
        tag: tag,
        startAt: widget.picker ? widget.startAt : now,
        endAt: widget.picker
            ? widget.endAt
            : now.add(const Duration(minutes: 1)),
        excludeShiftId: widget.excludeShiftId,
      );
      // Existing selections may have individual or overnight hours in the draft.
      // Evaluate their actual window instead of replacing it with the group default.
      if (widget.picker) {
        for (var i = 0; i < result.users.length; i++) {
          final window = widget.staffWindows[result.users[i].id];
          if (window == null) continue;
          var lookupPage = 1;
          while (true) {
            final scoped = await provider.searchUsers(
              result.users[i].name,
              lookupPage,
              startAt: window.start,
              endAt: window.end,
              excludeShiftId: widget.excludeShiftId,
            );
            final match = scoped.users
                .where((u) => u.id == result.users[i].id)
                .firstOrNull;
            if (match != null) {
              result.users[i] = match;
              break;
            }
            if (scoped.users.isEmpty || lookupPage * 30 >= scoped.total) break;
            lookupPage++;
          }
        }
      }
      if (!mounted || stamp != generation) return;
      setState(() {
        users = [if (more) ...users, ...result.users];
        if (widget.picker) {
          for (final user in result.users) {
            if (selected.containsKey(user.id)) selected[user.id] = user;
          }
        }
        total = result.total;
        if (more) page++;
        loading = false;
      });
    } catch (e) {
      if (mounted && stamp == generation) {
        setState(() {
          loading = false;
          loadError = e;
        });
      }
    }
  }

  void _setTag(String? next) {
    if (tag == next) return;
    tag = next;
    load();
  }

  void _setStatus(String? next) {
    status = next;
    load();
  }

  Future<void> filters() async {
    await showScheduleSheet<void>(
      context: context,
      builder: (sheet) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const ListTile(title: Text('Employment status')),
          for (final entry in employmentFilters.entries)
            ListTile(
              title: Text(entry.value),
              trailing: status == entry.key ? const Icon(Icons.check) : null,
              onTap: () {
                Navigator.pop(sheet);
                _setStatus(entry.key);
              },
            ),
        ],
      ),
    );
  }

  /// Applies server-confirmed tag state to the visible row and selection.
  void _replace(DirectoryUser next) {
    setState(() {
      final matchesTag =
          tag == null ||
          (tag == 'favourite' && next.isFavourite) ||
          (tag == 'emergency' && next.isEmergency);
      final index = users.indexWhere((u) => u.id == next.id);
      if (index >= 0) {
        if (matchesTag) {
          users[index] = next;
        } else {
          users.removeAt(index);
          total = (total - 1).clamp(0, total);
        }
      }
      if (selected.containsKey(next.id)) selected[next.id] = next;
    });
  }

  /// 404 for someone previously listed: the assignment ended. Drop them from
  /// the selection and reload the authoritative list.
  void _gone(String id, {bool announce = true}) {
    if (!mounted) return;
    setState(() => selected.remove(id));
    if (announce) showStaffErrorToast(context, notAssignedMessage);
    load();
  }

  void _toggle(DirectoryUser user) {
    // A client-side UX guard only — never the authorization boundary.
    // Server-evaluated booking conflicts cannot be selected.
    if (widget.picker &&
        user.available == false &&
        !selected.containsKey(user.id)) {
      return;
    }
    setState(() {
      if (selected.containsKey(user.id)) {
        selected.remove(user.id);
      } else if (selected.length < 100) {
        selected[user.id] = user;
      }
    });
  }

  Future<void> _setTags(
    DirectoryUser user, {
    bool? favourite,
    bool? emergency,
  }) async {
    try {
      final tags = await context.read<VenueManagerProvider>().setStaffTags(
        user.id,
        favourite: favourite,
        emergency: emergency,
      );
      if (!mounted) return;
      _replace(
        user.withTags(
          isFavourite: tags.isFavourite,
          isEmergency: tags.isEmergency,
        ),
      );
    } catch (e) {
      if (!mounted) return;
      if (isNotAssigned(e)) {
        _gone(user.id);
      } else {
        showStaffErrorToast(context, staffErrorMessage(e));
      }
    }
  }

  bool get _canSend =>
      context.read<VenueManagerProvider>().allows('staffing_request.create');

  Future<void> _sendOffer(Map<String, DirectoryUser> staff) async {
    if (widget.picker) {
      Navigator.pop(context, Map<String, DirectoryUser>.of(selected));
      return;
    }
    if (staff.isEmpty || !_canSend) return;
    final created = await Navigator.of(context).push<String>(
      MaterialPageRoute(builder: (_) => SendShiftScreen(initialStaff: staff)),
    );
    if (mounted && created != null) {
      setState(() {
        selected.clear();
        selecting = false;
      });
    }
  }

  Future<void> _openProfile(DirectoryUser user) async {
    final select = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => VenueStaffProfileScreen(
          user: user,
          selectionContext: selecting,
          onChanged: _replace,
          onGone: () => _gone(user.id, announce: false),
        ),
      ),
    );
    if (mounted && select == true && !selected.containsKey(user.id)) {
      final current = users.where((u) => u.id == user.id).firstOrNull;
      if (current != null) _toggle(current);
    }
  }

  void _run(_QuickAction action, DirectoryUser user) {
    switch (action) {
      case _QuickAction.favourite:
        _setTags(user, favourite: !user.isFavourite);
      case _QuickAction.emergency:
        _setTags(user, emergency: !user.isEmergency);
      case _QuickAction.sendOffer:
        _sendOffer({user.id: user});
      case _QuickAction.viewProfile:
        _openProfile(user);
    }
  }

  Future<void> _quickActions(DirectoryUser user, Rect anchor) async {
    if (quickOpen || selecting) return;
    quickOpen = true;
    final focus = FocusManager.instance.primaryFocus;
    final action = await showGeneralDialog<_QuickAction>(
      context: context,
      barrierDismissible: true,
      barrierLabel: 'Dismiss staff actions',
      barrierColor: const Color(0x55171922),
      transitionDuration: ShiftMotion.reduced(context)
          ? Duration.zero
          : const Duration(milliseconds: 180),
      pageBuilder: (dialog, animation, _) => _QuickActionsOverlay(
        user: user,
        anchor: anchor,
        actions: _actionsFor(user),
        animation: animation,
      ),
      transitionBuilder: (_, animation, secondary, child) => child,
    );
    quickOpen = false;
    if (!mounted) return;
    if (focus?.context != null) focus!.requestFocus();
    if (action != null) {
      _run(action, users.where((u) => u.id == user.id).firstOrNull ?? user);
    }
  }

  List<(_QuickAction, String, IconData)> _actionsFor(DirectoryUser u) => [
    (_QuickAction.viewProfile, 'View profile', Icons.person_outline),
    if (_canSend) (_QuickAction.sendOffer, 'Send offer', Icons.send_outlined),
    (
      _QuickAction.favourite,
      u.isFavourite ? 'Remove from favourite' : 'Add to favourite',
      Icons.favorite_border,
    ),
    (
      _QuickAction.emergency,
      u.isEmergency ? 'Remove from emergency' : 'Add to emergency',
      Icons.warning_amber_rounded,
    ),
  ];

  @override
  Widget build(BuildContext context) {
    final p = context.watch<VenueManagerProvider>();
    final canSend = p.allows('staffing_request.create');
    return Scaffold(
      backgroundColor: Theme.of(context).brightness == Brightness.dark
          ? const Color(0xFF1B1C21)
          : const Color(0xFFF6F6FA),
      body: SafeArea(
        bottom: false,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 4, 16, 0),
              child: ScheduleNavHeader(
                title: 'Users',
                backgroundColor: Colors.transparent,
                foreground: Theme.of(context).colorScheme.onSurface,
                titleStyle: Theme.of(context).textTheme.titleLarge?.copyWith(
                  fontSize: 28,
                  fontWeight: FontWeight.w700,
                ),
                centerTitle: false,
                trailing: widget.picker
                    ? null
                    : selecting
                    ? _PillButton(
                        key: const ValueKey('vm-users-done'),
                        label: 'Done',
                        onPressed: widget.picker
                            ? () => Navigator.pop(
                                context,
                                Map<String, DirectoryUser>.of(selected),
                              )
                            : () => setState(() {
                                selecting = false;
                                selected.clear();
                              }),
                      )
                    // "Edit" = the existing multi-select → Send Offer flow,
                    // only where the account may create staffing requests.
                    : canSend && p.allows('staff.view')
                    ? _PillButton(
                        key: const ValueKey('vm-users-select'),
                        label: 'Edit',
                        onPressed: () => setState(() => selecting = true),
                      )
                    : null,
              ),
            ),
            if (selecting)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 0),
                child: Text(
                  '${selected.length} selected',
                  style: ScheduleType.caption,
                ),
              ),
            const SizedBox(height: 10),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  Expanded(
                    child: Container(
                      constraints: const BoxConstraints(minHeight: 44),
                      decoration: BoxDecoration(
                        color: Theme.of(context).brightness == Brightness.dark
                            ? const Color(0xFF30323A)
                            : const Color(0xFFE7E7ED),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: TextField(
                        key: const ValueKey('vm-users-search'),
                        controller: search,
                        style: TextStyle(
                          fontSize: 13,
                          color: Theme.of(context).colorScheme.onSurface,
                        ),
                        textInputAction: TextInputAction.search,
                        decoration: const InputDecoration(
                          hintText: 'Search staff…',
                          hintStyle: TextStyle(color: Color(0xFF9CA3AF)),
                          isDense: true,
                          prefixIcon: Icon(
                            Icons.search,
                            size: 20,
                            color: Color(0xFF9CA3AF),
                          ),
                          border: InputBorder.none,
                          contentPadding: EdgeInsets.symmetric(vertical: 12),
                        ),
                        onChanged: (_) {
                          debounce?.cancel();
                          generation++;
                          debounce = Timer(
                            const Duration(milliseconds: 300),
                            () => load(),
                          );
                        },
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  _RoundButton(
                    key: const ValueKey('vm-users-filter'),
                    tooltip: 'Filter users',
                    icon: Icons.tune,
                    onPressed: filters,
                    dot: status != null,
                    size: 44,
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
              child: Column(
                children: [
                  Container(
                    decoration: BoxDecoration(
                      color: Theme.of(context).brightness == Brightness.dark
                          ? const Color(0xFF30323A)
                          : const Color(0xFFE7E7EC),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    padding: const EdgeInsets.all(4),
                    child: Stack(
                      children: [
                        Positioned.fill(
                          child: AnimatedAlign(
                            duration: ShiftMotion.reduced(context)
                                ? Duration.zero
                                : const Duration(milliseconds: 200),
                            curve: Curves.easeOutCubic,
                            alignment: Alignment(
                              tag == null
                                  ? -1
                                  : tag == 'favourite'
                                  ? 0
                                  : 1,
                              0,
                            ),
                            child: FractionallySizedBox(
                              widthFactor: 1 / 3,
                              heightFactor: 1,
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  color:
                                      Theme.of(context).brightness ==
                                          Brightness.dark
                                      ? const Color(0xFF555963)
                                      : Colors.white,
                                  borderRadius: BorderRadius.circular(7),
                                  boxShadow: const [
                                    BoxShadow(
                                      color: Color(0x10000000),
                                      blurRadius: 3,
                                      offset: Offset(0, 1),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                        Row(
                          children: [
                            for (final (value, label) in const [
                              (null, 'All'),
                              ('favourite', 'Favourite'),
                              ('emergency', 'Emergency'),
                            ])
                              Expanded(
                                child: Semantics(
                                  selected: tag == value,
                                  child: TextButton(
                                    key: ValueKey(
                                      'vm-users-chip-${value ?? 'all'}',
                                    ),
                                    onPressed: () => _setTag(value),
                                    style: TextButton.styleFrom(
                                      minimumSize: const Size(44, 44),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 2,
                                        vertical: 8,
                                      ),
                                      foregroundColor: Theme.of(
                                        context,
                                      ).colorScheme.onSurface,
                                      textStyle: Theme.of(context)
                                          .textTheme
                                          .labelLarge
                                          ?.copyWith(fontSize: 12),
                                    ),
                                    child: Text(
                                      label,
                                      textAlign: TextAlign.center,
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (status != null)
                    TextButton.icon(
                      onPressed: () => _setStatus(null),
                      icon: const Icon(Icons.close, size: 14),
                      label: Text(employmentFilters[status] ?? status!),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 8),
            Expanded(child: _body(p)),
            if (selecting)
              DecoratedBox(
                decoration: BoxDecoration(
                  color: Theme.of(context).scaffoldBackgroundColor,
                ),
                child: SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                    child: SizedBox(
                      width: double.infinity,
                      height: 56,
                      child: FilledButton.icon(
                        key: const ValueKey('vm-users-send-offer'),
                        style: FilledButton.styleFrom(
                          backgroundColor: staffNavy,
                          foregroundColor: Colors.white,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(16),
                          ),
                          textStyle: const TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        onPressed:
                            selected.isEmpty ||
                                (widget.picker &&
                                    selected.values.any(
                                      (u) => u.available == false,
                                    )) ||
                                (!widget.picker && !canSend)
                            ? null
                            : () => _sendOffer(
                                Map<String, DirectoryUser>.of(selected),
                              ),
                        icon: const Icon(Icons.send_rounded, size: 18),
                        label: Text(
                          widget.picker
                              ? 'Confirm (${selected.length})'
                              : 'Send Offer',
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _body(VenueManagerProvider p) {
    if (p.error != null) return VmError(message: p.error!, retry: p.refresh);
    if (!p.loading && !p.allows('staff.view')) {
      return const Center(
        child: Padding(
          padding: EdgeInsets.all(ScheduleTokens.homeInset),
          child: ScheduleMessageCard(
            title: 'Staff viewing is not permitted.',
            kind: ScheduleMessageKind.error,
          ),
        ),
      );
    }
    final error = loadError;
    if (error != null) {
      if (error is ApiException && error.statusCode == 403) {
        return const Center(
          child: Padding(
            padding: EdgeInsets.all(ScheduleTokens.homeInset),
            child: ScheduleMessageCard(
              title: 'You do not have permission to view staff.',
              kind: ScheduleMessageKind.error,
            ),
          ),
        );
      }
      return VmError(
        message: 'Unable to load staff. Please try again.',
        retry: load,
      );
    }
    if (loading && users.isEmpty || p.loading) return const _UsersSkeleton();
    final filtered = search.text.trim().isNotEmpty || status != null;
    return CrewRefreshIndicator(
      onRefresh: load,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Row(
              children: [
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      'STAFF',
                      style: ScheduleType.cardTitle.copyWith(
                        fontSize: 10,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ),
                // The server's total for this (filtered) directory query.
                Text(
                  '$total ${total == 1 ? 'member' : 'members'}',
                  key: const ValueKey('vm-users-count'),
                  style: ScheduleType.caption,
                ),
              ],
            ),
          ),
          if (users.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 32),
              child: Column(
                children: [
                  Text(
                    filtered
                        ? 'No staff match your search.'
                        : tag == 'favourite'
                        ? 'No favourite staff yet.'
                        : tag == 'emergency'
                        ? 'No emergency cover staff yet.'
                        : 'No staff assigned to you yet',
                    style: ScheduleTokens.body.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                    textAlign: TextAlign.center,
                  ),
                  if (!filtered && tag == null) ...[
                    const SizedBox(height: 6),
                    const Text(
                      'Your manager assigns staff to you',
                      style: ScheduleTokens.label,
                      textAlign: TextAlign.center,
                    ),
                  ],
                ],
              ),
            ),
          Material(
            color: Theme.of(context).brightness == Brightness.dark
                ? const Color(0xFF292C34)
                : Colors.white,
            borderRadius: BorderRadius.circular(17),
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                for (var i = 0; i < users.length; i++) ...[
                  if (i > 0)
                    Divider(
                      height: 1,
                      indent: selecting ? 88 : 58,
                      endIndent: 12,
                      color: Theme.of(
                        context,
                      ).dividerColor.withValues(alpha: .15),
                    ),
                  Opacity(
                    opacity: widget.picker && users[i].available == false
                        ? .45
                        : 1,
                    child: _StaffRow(
                      key: ValueKey('vm-users-row-${users[i].id}'),
                      user: users[i],
                      selecting: selecting,
                      selected: selected.containsKey(users[i].id),
                      onTap: () => selecting
                          ? _toggle(users[i])
                          : _openProfile(users[i]),
                      onLongPress: (anchor) => _quickActions(users[i], anchor),
                      semanticActions: {
                        for (final (action, label, _) in _actionsFor(users[i]))
                          CustomSemanticsAction(label: label): () =>
                              _run(action, users[i]),
                      },
                    ),
                  ),
                ],
              ],
            ),
          ),
          if (users.length < total)
            TextButton(
              onPressed: loading ? null : () => load(more: true),
              child: Text(loading ? 'Loading…' : 'Load more'),
            ),
        ],
      ),
    );
  }
}

class _StaffRow extends StatelessWidget {
  const _StaffRow({
    super.key,
    required this.user,
    required this.selecting,
    required this.selected,
    required this.onTap,
    this.onLongPress,
    this.semanticActions = const {},
  });
  final DirectoryUser user;
  final bool selecting, selected;
  final VoidCallback onTap;
  final ValueChanged<Rect>? onLongPress;
  final Map<CustomSemanticsAction, VoidCallback> semanticActions;
  @override
  Widget build(BuildContext context) => Builder(
    builder: (rowContext) => Semantics(
      container: true,
      customSemanticsActions: selecting ? const {} : semanticActions,
      selected: selecting ? selected : null,
      child: RawGestureDetector(
        gestures: {
          if (!selecting && onLongPress != null)
            LongPressGestureRecognizer:
                GestureRecognizerFactoryWithHandlers<
                  LongPressGestureRecognizer
                >(
                  () => LongPressGestureRecognizer(
                    duration: const Duration(milliseconds: 450),
                  ),
                  (instance) => instance
                    ..gestureSettings = const DeviceGestureSettings(
                      touchSlop: 9,
                    )
                    ..onLongPress = () {
                      final box = rowContext.findRenderObject()! as RenderBox;
                      onLongPress!(box.localToGlobal(Offset.zero) & box.size);
                    },
                ),
        },
        child: InkWell(
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 72),
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Row(
                children: [
                  if (selecting) ...[
                    _SquareCheck(checked: selected),
                    const SizedBox(width: 10),
                  ],
                  StaffInitialsSquare(name: user.name, size: 36, radius: 18),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          user.name,
                          style: const TextStyle(
                            fontSize: 13,
                            height: 1.38,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (user.jobRoleName != null)
                          Text(
                            user.jobRoleName!,
                            style: TextStyle(
                              fontSize: 11,
                              height: 1.36,
                              color: Theme.of(
                                context,
                              ).colorScheme.onSurfaceVariant,
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (user.available != null) ...[
                    const SizedBox(width: 8),
                    Flexible(
                      child: Align(
                        alignment: Alignment.centerRight,
                        heightFactor: 1,
                        child: _AvailabilityBadge(available: user.available!),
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
  );
}

class _SquareCheck extends StatelessWidget {
  const _SquareCheck({required this.checked});
  final bool checked;
  @override
  Widget build(BuildContext context) => AnimatedContainer(
    duration: ShiftMotion.reduced(context)
        ? Duration.zero
        : const Duration(milliseconds: 160),
    width: 22,
    height: 22,
    decoration: BoxDecoration(
      color: checked ? staffNavy : Colors.white,
      borderRadius: BorderRadius.circular(6),
      border: Border.all(color: checked ? staffNavy : _checkboxOff, width: 1.6),
    ),
    child: MotionContent(
      identity: checked,
      child: checked
          ? const Icon(Icons.check, size: 16, color: Colors.white)
          : const SizedBox.shrink(),
    ),
  );
}

class _RoundButton extends StatelessWidget {
  const _RoundButton({
    super.key,
    required this.tooltip,
    required this.icon,
    required this.onPressed,
    this.dot = false,
    this.size = 40,
  });
  final String tooltip;
  final IconData icon;
  final VoidCallback onPressed;
  final bool dot;
  final double size;
  @override
  Widget build(BuildContext context) => SizedBox(
    width: size,
    height: size,
    child: Tooltip(
      message: tooltip,
      child: Material(
        color: Theme.of(context).brightness == Brightness.dark
            ? const Color(0xFF30323A)
            : const Color(0xFFEBEBF0),
        shape: const CircleBorder(),
        child: InkWell(
          customBorder: const CircleBorder(),
          onTap: onPressed,
          child: Stack(
            alignment: Alignment.center,
            children: [
              Icon(
                icon,
                size: 22,
                color: Theme.of(context).colorScheme.onSurface,
              ),
              if (dot)
                const Positioned(
                  top: 11,
                  right: 11,
                  child: CircleAvatar(radius: 3.5, backgroundColor: staffNavy),
                ),
            ],
          ),
        ),
      ),
    ),
  );
}

class _PillButton extends StatelessWidget {
  const _PillButton({super.key, required this.label, required this.onPressed});
  final String label;
  final VoidCallback onPressed;
  @override
  Widget build(BuildContext context) => Material(
    color: Colors.transparent,
    shape: const StadiumBorder(),
    child: InkWell(
      customBorder: const StadiumBorder(),
      onTap: onPressed,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 44, minWidth: 64),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Center(
            widthFactor: 1,
            child: Text(
              label,
              style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
            ),
          ),
        ),
      ),
    ),
  );
}

class _UsersSkeleton extends StatelessWidget {
  const _UsersSkeleton();
  @override
  Widget build(BuildContext context) => ListView(
    key: const ValueKey('vm-users-skeleton'),
    padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
    physics: const NeverScrollableScrollPhysics(),
    children: [
      for (var i = 0; i < 5; i++)
        Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Container(
            height: 70,
            padding: const EdgeInsets.symmetric(horizontal: 14),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: _rowBorder),
            ),
            child: Row(
              children: [
                const CircleAvatar(
                  radius: 21,
                  backgroundColor: staffAvatarBackground,
                ),
                const SizedBox(width: 12),
                Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: 130,
                      height: 12,
                      decoration: BoxDecoration(
                        color: const Color(0xFFF1F0EC),
                        borderRadius: BorderRadius.circular(6),
                      ),
                    ),
                    const SizedBox(height: 8),
                    Container(
                      width: 80,
                      height: 10,
                      decoration: BoxDecoration(
                        color: const Color(0xFFF5F4F1),
                        borderRadius: BorderRadius.circular(5),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
    ],
  );
}

class _QuickActionsOverlay extends StatelessWidget {
  const _QuickActionsOverlay({
    required this.user,
    required this.anchor,
    required this.actions,
    required this.animation,
  });
  final DirectoryUser user;
  final Rect anchor;
  final Animation<double> animation;
  final List<(_QuickAction, String, IconData)> actions;
  @override
  Widget build(BuildContext context) {
    final media = MediaQuery.of(context);
    final surface = Theme.of(context).brightness == Brightness.dark
        ? const Color(0xFF292C34)
        : Colors.white;
    final top = media.padding.top + 12.0;
    final bottom = media.size.height - media.padding.bottom - 12.0;
    final width = math.min(260.0, media.size.width - 36);
    final menuHeight = math
        .min(
          actions.length * math.max(48.0, 40.0 * media.textScaler.scale(1)),
          bottom - top,
        )
        .toDouble();
    final rowTop = anchor.top
        .clamp(top, math.max(top, bottom - anchor.height))
        .toDouble();
    final above = rowTop + anchor.height + 10 + menuHeight > bottom;
    final menuTop =
        (above ? rowTop - 10 - menuHeight : rowTop + anchor.height + 10)
            .clamp(top, math.max(top, bottom - menuHeight))
            .toDouble();
    final curve = animation.drive(CurveTween(curve: Curves.easeOutCubic));
    return Stack(
      children: [
        Positioned(
          left: anchor.left,
          top: rowTop,
          width: anchor.width,
          child: ExcludeSemantics(
            child: IgnorePointer(
              child: ScaleTransition(
                scale: Tween(
                  begin: 1.0,
                  end: ShiftMotion.reduced(context) ? 1.0 : 1.012,
                ).animate(curve),
                child: Material(
                  color: surface,
                  borderRadius: BorderRadius.circular(15),
                  elevation: 5,
                  child: _StaffRow(
                    user: user,
                    selecting: false,
                    selected: false,
                    onTap: () {},
                  ),
                ),
              ),
            ),
          ),
        ),
        Positioned(
          left: (anchor.right - width).clamp(
            18.0,
            media.size.width - width - 18,
          ),
          top: menuTop,
          width: width,
          child: FadeTransition(
            opacity: curve,
            child: ScaleTransition(
              alignment: above ? Alignment.bottomRight : Alignment.topRight,
              scale: Tween(begin: .96, end: 1.0).animate(curve),
              child: Material(
                key: const ValueKey('vm-quick-actions'),
                color: surface,
                elevation: 8,
                borderRadius: BorderRadius.circular(14),
                clipBehavior: Clip.antiAlias,
                child: ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: menuHeight),
                  child: SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (var i = 0; i < actions.length; i++) ...[
                          if (i > 0)
                            Divider(
                              height: 1,
                              color: Theme.of(
                                context,
                              ).dividerColor.withValues(alpha: .15),
                            ),
                          InkWell(
                            key: ValueKey(
                              'vm-quick-action-${actions[i].$1.name}',
                            ),
                            autofocus: i == 0,
                            onTap: () => Navigator.pop(context, actions[i].$1),
                            child: ConstrainedBox(
                              constraints: const BoxConstraints(minHeight: 48),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 15,
                                  vertical: 12,
                                ),
                                child: Row(
                                  children: [
                                    Expanded(
                                      child: Text(
                                        actions[i].$2,
                                        style: const TextStyle(fontSize: 14),
                                      ),
                                    ),
                                    const SizedBox(width: 12),
                                    Icon(actions[i].$3, size: 20),
                                  ],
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
      ],
    );
  }
}

import '../../core/widgets/crew_spinner.dart';
import '../../core/motion/shift_motion.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../../core/api/api_client.dart';
import '../../core/widgets/schedule_feedback.dart';
import '../../core/widgets/schedule_toast.dart';
import 'send_shift_screen.dart';
import 'venue_manager_provider.dart';
import 'venue_manager_screens.dart' show initials;

const staffNavy = Color(0xFF0F172A);
const staffAvatarBackground = Color(0xFFEDEBE6);
const staffMuted = Color(0xFF6B7280);
const _sectionGrey = Color(0xFF9CA3AF);

const _dayOff = Color(0xFFF1F1F3);

const notAssignedMessage = 'This staff member is no longer assigned to you';

/// "full_time" → "Full time". Formatting only — the value itself is the
/// server's; nothing is invented when it is absent.
String humanizeToken(String value) {
  final words = value.replaceAll(RegExp(r'[_-]+'), ' ').trim();
  if (words.isEmpty) return value;
  return words[0].toUpperCase() + words.substring(1).toLowerCase();
}

String yearsLabel(int years) => years == 1 ? '1 year' : '$years years';

/// Error copy for a failed staff call. 404 means the assignment ended.
String staffErrorMessage(Object error, {String action = 'update'}) {
  if (error is ApiException && error.statusCode == 404) {
    return notAssignedMessage;
  }
  if (error is ApiException && error.statusCode == 403) {
    return action == 'view'
        ? 'You do not have permission to view this staff member.'
        : 'You do not have permission to change staff tags.';
  }
  if (error is! ApiException) {
    final network = userMessageFor(error, fallback: '');
    if (network.isNotEmpty) return network;
  }
  return action == 'view'
      ? 'Unable to load this staff profile. Please try again.'
      : 'Unable to update this staff member. Please try again.';
}

bool isNotAssigned(Object error) =>
    error is ApiException && error.statusCode == 404;

void showStaffErrorToast(BuildContext context, String message) =>
    ScheduleToast.show(context, message, kind: ScheduleMessageKind.error);

/// Neutral initials tile — never a fabricated photo.
class StaffInitialsSquare extends StatelessWidget {
  const StaffInitialsSquare({
    super.key,
    required this.name,
    required this.size,
    this.radius,
  });
  final String name;
  final double size;
  final double? radius;
  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: staffAvatarBackground,
        borderRadius: BorderRadius.circular(radius ?? size * .27),
      ),
      child: Text(
        initials(name),
        textScaler: TextScaler.noScaling,
        style: TextStyle(
          fontSize: size * .3,
          fontWeight: FontWeight.w800,
          color: staffNavy,
        ),
      ),
    ),
  );
}

class _SectionHeader extends StatelessWidget {
  const _SectionHeader(this.text);
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 14, bottom: 5),
    child: Semantics(
      header: true,
      child: Text(
        text,
        style: const TextStyle(
          fontSize: 10,
          fontWeight: FontWeight.w700,
          letterSpacing: .7,
          color: _sectionGrey,
        ),
      ),
    ),
  );
}

class _KeyValue extends StatelessWidget {
  const _KeyValue(this.label, this.value);
  final String label, value;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 10),
    child: LayoutBuilder(
      builder: (context, bounds) {
        final labelWidget = Text(
          label,
          style: TextStyle(
            fontSize: 12,
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        );
        final valueWidget = Text(
          value,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w500,
            color: Theme.of(context).colorScheme.onSurface,
          ),
        );
        if (MediaQuery.textScalerOf(context).scale(1) >= 1.5) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [labelWidget, const SizedBox(height: 4), valueWidget],
          );
        }
        return Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(child: labelWidget),
            const SizedBox(width: 14),
            Expanded(
              child: Align(alignment: Alignment.topRight, child: valueWidget),
            ),
          ],
        );
      },
    ),
  );
}

const _notProvided = Padding(
  padding: EdgeInsets.symmetric(vertical: 4),
  child: Text(
    'Not provided',
    style: TextStyle(fontSize: 14, color: _sectionGrey),
  ),
);

const _week = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

class _Days extends StatelessWidget {
  const _Days(this.days);
  final Set<String> days;
  @override
  Widget build(BuildContext context) {
    final lower = days.map((d) => d.toLowerCase()).toSet();
    return Row(
      children: [
        for (final day in _week)
          Expanded(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 3),
              child: Semantics(
                label:
                    '$day: ${lower.contains(day.toLowerCase()) ? 'available' : 'not listed'}',
                child: ExcludeSemantics(
                  child: ConstrainedBox(
                    constraints: BoxConstraints(
                      minHeight: 33 * MediaQuery.textScalerOf(context).scale(1),
                    ),
                    child: Container(
                      key: ValueKey(
                        'vm-staff-day-$day-${lower.contains(day.toLowerCase()) ? 'on' : 'off'}',
                      ),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: lower.contains(day.toLowerCase())
                            ? staffNavy
                            : _dayOff,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Text(
                        day[0],
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w700,
                          color: lower.contains(day.toLowerCase())
                              ? Colors.white
                              : _sectionGrey,
                        ),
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

/// Venue Manager view of one assigned staff member.
class VenueStaffProfileScreen extends StatefulWidget {
  const VenueStaffProfileScreen({
    super.key,
    required this.user,
    this.selectionContext = false,
    this.onChanged,
    this.onGone,
  });
  final DirectoryUser user;

  /// Opened while selecting staff: the primary action returns `true`
  /// ("select this staff member") instead of opening Send Shift.
  final bool selectionContext;

  /// Receives the row with the server-confirmed tag state after a change.
  final ValueChanged<DirectoryUser>? onChanged;

  /// Called once when the server says this staff member is no longer
  /// assigned (404), so the list behind can refresh.
  final VoidCallback? onGone;
  @override
  State<VenueStaffProfileScreen> createState() =>
      _VenueStaffProfileScreenState();
}

class _VenueStaffProfileScreenState extends State<VenueStaffProfileScreen> {
  VenueStaffProfile? profile;
  Object? error;
  bool busy = false;
  late DirectoryUser user = widget.user;
  bool _goneReported = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      error = null;
      profile = null;
    });
    try {
      final loaded = await context
          .read<VenueManagerProvider>()
          .fetchStaffProfile(widget.user.id);
      if (mounted) setState(() => profile = loaded);
    } catch (e) {
      if (!mounted) return;
      setState(() => error = e);
      if (isNotAssigned(e)) _reportGone();
    }
  }

  void _reportGone() {
    if (_goneReported) return;
    _goneReported = true;
    widget.onGone?.call();
  }

  Future<void> _toggleTag({bool emergency = false}) async {
    final current = profile;
    if (current == null || busy) return;
    setState(() => busy = true);
    try {
      final tags = await context.read<VenueManagerProvider>().setStaffTags(
        current.id,
        favourite: emergency ? null : !current.isFavourite,
        emergency: emergency ? !current.isEmergency : null,
      );
      if (!mounted) return;
      setState(() {
        current.isFavourite = tags.isFavourite;
        current.isEmergency = tags.isEmergency;
        user = user.withTags(
          isFavourite: tags.isFavourite,
          isEmergency: tags.isEmergency,
        );
      });
      widget.onChanged?.call(user);
    } catch (e) {
      if (!mounted) return;
      if (isNotAssigned(e)) {
        // The inline "no longer assigned" state replaces the profile; a toast
        // would announce the same message twice.
        setState(() => error = e);
        _reportGone();
      } else {
        showStaffErrorToast(context, staffErrorMessage(e));
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  void _primary() {
    if (widget.selectionContext) {
      Navigator.pop(context, true);
      return;
    }
    Navigator.of(context).push(
      MaterialPageRoute<String>(
        builder: (_) => SendShiftScreen(initialStaff: {user.id: user}),
      ),
    );
  }

  Color get _surface => Theme.of(context).brightness == Brightness.dark
      ? const Color(0xFF292C34)
      : Colors.white;
  Widget _group(List<Widget> children) => Container(
    decoration: BoxDecoration(
      color: _surface,
      borderRadius: BorderRadius.circular(18),
    ),
    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0)
            Divider(
              height: 1,
              color: Theme.of(context).dividerColor.withValues(alpha: .15),
            ),
          children[i],
        ],
      ],
    ),
  );
  @override
  Widget build(BuildContext context) {
    final p = context.watch<VenueManagerProvider>();
    final current = profile;
    final canSend = p.allows('staffing_request.create');
    final gone = error != null && isNotAssigned(error!);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final ios = Theme.of(context).platform == TargetPlatform.iOS;
    final ink = dark ? const Color(0xFFF0F1F5) : const Color(0xFF192237);
    final bg = dark ? const Color(0xFF1B1C21) : const Color(0xFFF2F3F8);
    return Scaffold(
      key: const ValueKey('vm-staff-profile'),
      backgroundColor: bg,
      extendBody: ios,
      appBar: AppBar(
        backgroundColor: bg,
        foregroundColor: ink,
        surfaceTintColor: Colors.transparent,
        title: Text(
          'Staff profile',
          style: TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w600,
            color: ink,
          ),
        ),
        centerTitle: true,
        leading: IconButton(
          tooltip: 'Back',
          icon: const Icon(Icons.chevron_left),
          onPressed: () => Navigator.maybePop(context),
        ),
        actions: [
          PopupMenuButton<bool>(
            key: const ValueKey('vm-staff-profile-more'),
            tooltip: 'More staff actions',
            enabled: current != null && !busy && !gone,
            icon: const Icon(Icons.more_horiz),
            position: PopupMenuPosition.under,
            color: _surface,
            surfaceTintColor: Colors.transparent,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(15),
            ),
            popUpAnimationStyle: AnimationStyle(
              duration: ShiftMotion.reduced(context)
                  ? Duration.zero
                  : const Duration(milliseconds: 160),
            ),
            onSelected: (emergency) => _toggleTag(emergency: emergency),
            itemBuilder: (_) => [
              PopupMenuItem(
                value: false,
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        current!.isFavourite
                            ? 'Remove from favourite'
                            : 'Add to favourite',
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                    const SizedBox(width: 12),
                    const Icon(Icons.favorite_border, size: 18),
                  ],
                ),
              ),
              const PopupMenuDivider(height: 1),
              PopupMenuItem(
                value: true,
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        current.isEmergency
                            ? 'Remove from emergency'
                            : 'Add to emergency',
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                    const SizedBox(width: 12),
                    const Icon(Icons.bolt_outlined, size: 18),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: ListView(
        padding: EdgeInsets.fromLTRB(20, 8, 20, ios ? 110 : 24),
        children: [
          Center(
            child: StaffInitialsSquare(name: user.name, size: 64, radius: 32),
          ),
          const SizedBox(height: 9),
          Text(
            user.name.toUpperCase(),
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 23,
              height: 1.22,
              fontWeight: FontWeight.w700,
              color: ink,
            ),
          ),
          const SizedBox(height: 14),
          if (error != null)
            ScheduleMessageCard(
              title: staffErrorMessage(error!, action: 'view'),
              kind: ScheduleMessageKind.error,
              actionLabel:
                  gone ||
                      (error is ApiException &&
                          (error as ApiException).statusCode == 403)
                  ? null
                  : 'Retry',
              onAction: _load,
            )
          else if (current == null)
            const Padding(
              padding: EdgeInsets.all(32),
              child: Center(child: CrewSpinner()),
            )
          else
            ..._sections(current),
        ],
      ),
      bottomNavigationBar: ColoredBox(
        color: ios ? Colors.transparent : _surface,
        child: SafeArea(
          top: false,
          child: Padding(
            padding: EdgeInsets.fromLTRB(ios ? 24 : 20, 10, ios ? 24 : 20, 12),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (!widget.selectionContext && !canSend && !p.loading)
                  const Padding(
                    padding: EdgeInsets.only(bottom: 8),
                    child: Text('Your account cannot send shift offers.'),
                  ),
                SizedBox(
                  width: double.infinity,
                  child: FilledButton.icon(
                    key: const ValueKey('vm-staff-profile-primary'),
                    style: FilledButton.styleFrom(
                      minimumSize: Size.fromHeight(ios ? 52 : 48),
                      backgroundColor: dark
                          ? const Color(0xFFF3F4F8)
                          : Colors.black,
                      foregroundColor: dark ? staffNavy : Colors.white,
                      elevation: ios ? 5 : 0,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(ios ? 28 : 12),
                      ),
                    ),
                    onPressed:
                        current == null ||
                            error != null ||
                            (!widget.selectionContext && !canSend)
                        ? null
                        : _primary,
                    icon: const Icon(Icons.send_outlined, size: 17),
                    label: Text(
                      widget.selectionContext ? 'Select Staff' : 'Send Offer',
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

  List<Widget> _sections(VenueStaffProfile profile) => [
    _group(const [
      Padding(
        padding: EdgeInsets.symmetric(vertical: 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Staff reviews',
              style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
            ),
            SizedBox(height: 6),
            Text(
              'Review summary is not available for this profile.',
              style: TextStyle(fontSize: 12, color: staffMuted),
            ),
          ],
        ),
      ),
    ]),
    const _SectionHeader('WORK PROFILE'),
    _group([
      _KeyValue('Primary role', profile.jobRoleName ?? 'Not provided'),
      _KeyValue(
        'Employment type',
        profile.employmentType == null
            ? 'Not provided'
            : humanizeToken(profile.employmentType!),
      ),
      _KeyValue(
        'Experience',
        profile.yearsExperience == null
            ? 'Not provided'
            : yearsLabel(profile.yearsExperience!),
      ),
    ]),
    const _SectionHeader('SKILLS'),
    Wrap(
      spacing: 5,
      runSpacing: 5,
      children: [
        for (final skill
            in profile.skills.isEmpty ? ['Not provided'] : profile.skills)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: _surface,
              borderRadius: BorderRadius.circular(24),
            ),
            child: Text(
              skill,
              style: const TextStyle(fontSize: 11, height: 1.45),
            ),
          ),
      ],
    ),
    const _SectionHeader('AVAILABILITY'),
    _group([
      Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: profile.availableDays.isEmpty
            ? _notProvided
            : _Days(profile.availableDays),
      ),
      _KeyValue(
        'Preferred shift',
        profile.preferredShiftTimes ?? 'Not provided',
      ),
      _KeyValue(
        'Maximum hours',
        profile.maxHoursPerWeek == null
            ? 'Not provided'
            : '${profile.maxHoursPerWeek} hrs/week',
      ),
    ]),
  ];
}

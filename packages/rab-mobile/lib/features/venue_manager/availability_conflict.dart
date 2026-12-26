import 'package:flutter/material.dart';

import '../../core/api/api_client.dart';
import '../../core/theme/schedule_tokens.dart';
import '../../core/widgets/schedule_feedback.dart';

const _navy = Color(0xFF0F172A);
const _weekdays = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

/// "Tuesday and Sunday" — declared days in calendar order (same wording as the web console and the server message).
String formatWeekdayList(Iterable<String> days) {
  final ordered = _weekdays.where(days.contains).toList();
  if (ordered.length <= 1) return ordered.join();
  return '${ordered.sublist(0, ordered.length - 1).join(', ')} and ${ordered.last}';
}

class AvailabilityConflictEntry {
  AvailabilityConflictEntry(
    this.staffProfileId,
    this.staffName,
    this.availableDays,
    this.dates,
    this.weekdays,
  );
  final String staffProfileId;
  final String staffName;
  final List<String> availableDays;
  final List<String> dates;
  final List<String> weekdays;
}

/// The server's `STAFF_AVAILABILITY_CONFLICT` (409): nothing was created. Submitting again with
/// [acknowledgements] lets the request through; a Manager still has to approve it (and acknowledge again).
class AvailabilityConflict {
  AvailabilityConflict(this.totalRecipients, this.entries, this.unknownCount);
  final int totalRecipients;
  final List<AvailabilityConflictEntry> entries;
  final int unknownCount;

  static AvailabilityConflict? fromError(Object error) {
    if (error is! ApiException ||
        error.statusCode != 409 ||
        error.code != 'STAFF_AVAILABILITY_CONFLICT') {
      return null;
    }
    final raw = error.body?['conflicts'];
    if (raw is! List) return null;
    final entries = raw.whereType<Map>().map((c) {
      final dates = (c['conflictDates'] as List? ?? const []).whereType<Map>();
      return AvailabilityConflictEntry(
        c['staffProfileId'] as String,
        (c['staffName'] as String?) ?? 'This staff member',
        (c['availableDays'] as List? ?? const []).cast<String>(),
        dates.map((d) => d['date'] as String).toList(),
        dates.map((d) => d['weekday'] as String).toList(),
      );
    }).toList();
    final unknown = error.body?['unknownAvailability'];
    return AvailabilityConflict(
      (error.body?['totalRecipients'] as num?)?.toInt() ?? entries.length,
      entries,
      unknown is List ? unknown.length : 0,
    );
  }

  List<Map<String, dynamic>> get acknowledgements => [
    for (final e in entries)
      {'staffProfileId': e.staffProfileId, 'dates': e.dates},
  ];
}

/// Staff availability warning. Returns true only on an explicit "Submit anyway"; dismissing or Cancel returns false.
Future<bool> confirmAvailabilityConflict(
  BuildContext context,
  AvailabilityConflict conflict,
) async {
  final result = await showScheduleSheet<bool>(
    context: context,
    backgroundColor: Theme.of(context).colorScheme.surface,
    animationStyle: MediaQuery.disableAnimationsOf(context)
        ? AnimationStyle.noAnimation
        : null,
    builder: (sheet) => Column(
      key: const ValueKey('availability-conflict-sheet'),
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          'Check staff availability',
          style: TextStyle(
            fontSize: 20,
            fontWeight: FontWeight.w700,
            color: Theme.of(context).colorScheme.onSurface,
          ),
        ),
        const SizedBox(height: ScheduleTokens.sheetTextGap),
        const Icon(Icons.warning_amber_rounded, color: Colors.amber, size: 32),
        for (final entry in conflict.entries)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              '${entry.staffName} has marked themselves unavailable for this shift.',
            ),
          ),
        const Text('A manager still needs to approve this request.'),
        const SizedBox(height: 20),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(
                style: OutlinedButton.styleFrom(minimumSize: const Size(0, 48)),
                onPressed: () => Navigator.pop(sheet, false),
                child: const Text('Cancel'),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: _navy,
                  minimumSize: const Size(0, 48),
                ),
                onPressed: () => Navigator.pop(sheet, true),
                child: const Text('Confirm anyway'),
              ),
            ),
          ],
        ),
      ],
    ),
  );
  return result == true;
}

import 'sent_shift.dart';
import 'package:flutter/foundation.dart';
import '../../core/api/api_client.dart';
import '../../core/models/offer.dart';
import '../../core/polling/recent_read.dart';
import '../../core/polling/single_flight.dart';
import '../../core/theme/shift_visual_style.dart';
import '../../core/theme/display_labels.dart';
import 'confirmed_staff.dart';
import 'shift_report.dart';

class VenueEvent implements ShiftDeckRecord {
  VenueEvent(
    this.json, {
    required String role,
    required this.venue,
    this.venueAddress = '',
  }) : role = displayRoleName(role);
  final Map<String, dynamic> json;
  final String role, venue, venueAddress;
  String get title => (json['partyName'] as String?)?.trim().isNotEmpty == true
      ? (json['partyName'] as String).trim()
      : role;
  @override
  String get id => json['id'] as String;
  @override
  String get shiftId => id;
  String get createdBy => json['createdBy'] as String? ?? '';
  String get address => (json['address'] as String?)?.trim().isNotEmpty == true
      ? json['address'] as String
      : venueAddress;
  String get notes => json['notes'] as String? ?? '';
  String get status => json['status'] as String;
  DateTime get start => DateTime.parse(json['startsAt'] as String).toLocal();
  DateTime get end => DateTime.parse(json['endsAt'] as String).toLocal();
  int get required => json['requiredCount'] as int;
  int get filled => json['filledCount'] as int;
  int get vacancies => (required - filled).clamp(0, required);
}

/// One row of `GET /staff/venue-directory` — only Staff the Initial Manager
/// explicitly assigned to this Venue Manager. There is no discovery pool and
/// no client-side team mutation: the VM can never add or remove members.
class DirectoryUser {
  DirectoryUser.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      name = '${json['firstName'] ?? ''} ${json['lastName'] ?? ''}'.trim(),
      status = json['employmentStatus'] as String? ?? '',
      jobRoleName = _blankToNull(json['jobRoleName']),
      isFavourite = json['isFavourite'] == true,
      isEmergency = json['isEmergency'] == true,
      // Real, backend-derived (see AvailabilityService) — present only
      // when the caller asked for a specific shift window; `null` means
      // "not evaluated for a window," never "unavailable." Employment
      // eligibility (deactivated/suspended/pending-invite) never even
      // reaches this model — those accounts are excluded server-side
      // before this list is built at all.
      available = json['available'] as bool?;
  DirectoryUser._(
    this.id,
    this.name,
    this.status,
    this.jobRoleName,
    this.isFavourite,
    this.isEmergency,
    this.available,
  );
  final String id, name, status;
  final String? jobRoleName;
  final bool isFavourite, isEmergency;
  final bool? available;

  /// Applies the server's confirmed tag state (never an optimistic guess).
  DirectoryUser withTags({bool? isFavourite, bool? isEmergency}) =>
      DirectoryUser._(
        id,
        name,
        status,
        jobRoleName,
        isFavourite ?? this.isFavourite,
        isEmergency ?? this.isEmergency,
        available,
      );
}

String? _blankToNull(Object? value) {
  final text = value is String ? value.trim() : null;
  return text == null || text.isEmpty ? null : text;
}

/// `GET /staff/venue-directory/:staffId` — every optional field is rendered
/// only when the server provides it. Per-shift reviews exist, but this scoped
/// endpoint does not expose a review aggregate, so it has no rating field.
class VenueStaffProfile {
  VenueStaffProfile.fromJson(Map<String, dynamic> json)
    : id = json['id'] as String,
      firstName = json['firstName'] as String? ?? '',
      lastName = json['lastName'] as String? ?? '',
      jobRoleName = _blankToNull(json['jobRoleName']),
      employmentType = _blankToNull(json['employmentType']),
      yearsExperience = (json['yearsExperience'] as num?)?.toInt(),
      skills = [
        for (final s in (json['skills'] as List?) ?? const [])
          if (_blankToNull(s) != null) _blankToNull(s)!,
      ],
      availableDays = {
        for (final d in (json['availableDays'] as List?) ?? const [])
          if (d is String) d,
      },
      preferredShiftTimes = _blankToNull(json['preferredShiftTimes']),
      maxHoursPerWeek = (json['maxHoursPerWeek'] as num?)?.toInt(),
      isFavourite = json['isFavourite'] == true,
      isEmergency = json['isEmergency'] == true;
  final String id, firstName, lastName;
  final String? jobRoleName, employmentType, preferredShiftTimes;
  final int? yearsExperience, maxHoursPerWeek;
  final List<String> skills;

  /// Subset of 'Monday'..'Sunday' exactly as the server sent it.
  final Set<String> availableDays;
  bool isFavourite, isEmergency;
  String get name => '$firstName $lastName'.trim();
}

/// A venue row from `GET /venues?includeArchived=true` that is archived
/// (wave 5: `status == 'archived'` stays the source of truth; venues archived
/// before wave 5 have no `archivedAt`). Archived venues still name historical
/// shifts but are never offered for new work.
bool isArchivedVenue(Map<String, dynamic> venue) =>
    venue['status'] == 'archived' || venue['archivedAt'] != null;

/// Whether the `{data, total, hasMore}` page just read is the last one, given
/// [loaded] rows read so far across every page. `hasMore` decides when the
/// server sends it; otherwise the list ends at `total`. `GET /offers` sends
/// `total: null` after page 1 (owner decision 60). A page with neither cannot
/// say where the list ends, so it throws rather than guessing a short list.
bool isLastListPage(Map<dynamic, dynamic> response, int loaded) {
  final hasMore = response['hasMore'];
  if (hasMore is bool) return !hasMore;
  final total = response['total'];
  if (total is num) return loaded >= total;
  throw StateError('The list could not be loaded. Please refresh.');
}

/// Consumes the existing scoped APIs using the authenticated session client.
/// No venue, organisation or workspace selectors are sent by this provider.
class VenueManagerProvider extends ChangeNotifier {
  /// [clock]: the monotonic clock of the M2 reuse window (tests only).
  VenueManagerProvider(this.api, this.userId, {Duration Function()? clock})
    : _clock = clock;
  final ApiClient api;
  final Duration Function()? _clock;

  /// Owner M2: when each Sent Shifts tab's rows were just loaded (memory only,
  /// gone with this provider at sign-out or a user switch).
  final Map<String, RecentRead> _recentSent = {};
  RecentRead _recentSentView(String view) =>
      _recentSent.putIfAbsent(view, () => RecentRead(api, clock: _clock));
  void _forgetRecentSent() {
    for (final recent in _recentSent.values) {
      recent.invalidate();
    }
  }

  /// Whether [view]'s rows would be reused without a request (tests only).
  @visibleForTesting
  bool sentReuseFresh(String view) => _recentSent[view]?.isFresh ?? false;

  final String userId;
  bool loading = true;
  String? error;
  DateTime? updatedAt;
  Map<String, dynamic> capabilities = {};
  List<VenueEvent> events = [];
  List<OfferSummary> offers = [];

  /// Sent Shifts "All" view: every submitted request that is NOT expired (server `/shifts/sent?view=all`).
  List<SentShift> sentShifts = [];

  /// Server tab counts for Sent Shifts: all / pending / accepted / confirmed / declined / expired, plus `submitted` —
  /// the number of distinct requests this Venue Manager submitted (one request = one, however many staff it reached).
  Map<String, int> sentCounts = {};
  int? get sentSubmitted => sentCounts['submitted'];

  /// The Sent Shifts tab on screen (`all` or another server view). Its rows are
  /// re-read by every full refresh and by the Sent Shifts first-page poll.
  String sentView = 'all';

  /// Rows of the non-All tabs that have been opened (All is [sentShifts]).
  final Map<String, List<SentShift>> _sentViewRows = {};

  /// A tab's rows, or null while that tab has never loaded.
  List<SentShift>? sentRows(String view) =>
      view == 'all' ? sentShifts : _sentViewRows[view];

  /// The last failure loading a non-All tab that has no rows yet.
  final Map<String, String> sentViewErrors = {};

  /// Page size of the Sent Shifts poll (first page only, API contract §1).
  static const sentPollLimit = 50;

  /// One Sent Shifts tab, filtered and paginated by the server (never by the phone).
  Future<List<SentShift>> loadSentView(String view) async =>
      (await all('/shifts/sent?view=$view')).map(SentShift.fromJson).toList();

  /// Selects a Sent Shifts tab (a user action: no background header). A tab
  /// that has never loaded is read in full; one already loaded re-reads its
  /// first page, as every tab used to re-query when it was selected, unless
  /// it was just loaded (owner M2: under 10 s ago, nothing written since).
  Future<void> selectSentView(String view) async {
    sentView = view;
    notifyListeners();
    if (view == 'all') return;
    if (_sentViewRows.containsKey(view)) {
      try {
        await pollSentView(background: false, reuseRecent: true);
      } catch (_) {
        // Kept rows + the non-blocking refreshFailed notice.
      }
      return;
    }
    final generation = _generation;
    final recent = _recentSentView(view);
    final ticket = recent.begin();
    try {
      final rows = await loadSentView(view);
      if (_disposed || generation != _generation) return;
      _sentViewRows[view] = rows;
      sentViewErrors.remove(view);
      recent.loaded(ticket);
    } catch (e) {
      if (_disposed) return;
      // BUG-022: a 403 on a tab's first load clears every list, not only
      // this tab's error line, even when a newer read overtook this one.
      if (permissionLost(e)) return;
      if (generation != _generation) return;
      recent.invalidate();
      sentViewErrors[view] = _message(e);
    }
    notifyListeners();
  }

  /// The Sent Shifts poll: ONLY the first page of the tab on screen
  /// (`/shifts/sent?view=<tab>&page=1&limit=50`), merged into the rows already
  /// loaded (nothing loaded is discarded) together with the server's tab
  /// `counts`. Skipped while a full refresh is in flight (no overlap: that
  /// refresh brings fresher data anyway). Throws on failure, after recording a
  /// non-blocking [refreshFailed] — the rows on screen stay.
  ///
  /// [reuseRecent] (owner M2: coming back to the screen, re-selecting a tab):
  /// rows of that tab loaded less than 10 s ago, with nothing written since,
  /// are kept without a request (see [RecentRead]). The timer always reads.
  Future<void> pollSentView({
    bool background = true,
    bool reuseRecent = false,
  }) async {
    if (_disposed || _refreshFlight.isRunning || updatedAt == null) return;
    final view = sentView;
    final recent = _recentSentView(view);
    if (reuseRecent) {
      if (recent.isFresh) return;
    } else {
      recent.invalidate();
    }
    final ticket = recent.begin();
    final generation = _generation;
    final Map<String, dynamic> response;
    try {
      response = Map<String, dynamic>.from(
        await api.get(
              '/shifts/sent?view=$view&page=1&limit=$sentPollLimit',
              background: background,
            )
            as Map,
      );
    } catch (e) {
      // BUG-022: a 403 clears every list even when a refresh overtook it.
      if (_disposed || permissionLost(e) || generation != _generation) {
        rethrow;
      }
      recent.invalidate();
      _backgroundFailure(e);
      notifyListeners();
      rethrow;
    }
    if (_disposed || generation != _generation) return;
    final page = (response['data'] as List)
        .map((j) => SentShift.fromJson(Map<String, dynamic>.from(j as Map)))
        .toList();
    final total = (response['total'] as num?)?.toInt();
    if (view == 'all') {
      sentShifts = mergeSentFirstPage(sentShifts, page, total: total);
    } else if (_sentViewRows.containsKey(view)) {
      _sentViewRows[view] = mergeSentFirstPage(
        _sentViewRows[view]!,
        page,
        total: total,
      );
    }
    final counts = response['counts'];
    if (counts is Map) sentCounts = _counts(counts);
    refreshFailed = false;
    recent.loaded(ticket);
    notifyListeners();
  }

  /// Merges a fresh first page (server order `submittedAt DESC, id DESC`) into
  /// the rows already loaded: the page is authoritative for everything down to
  /// its last row; rows further down that the page did not reach are kept as
  /// last read. A page that holds the whole list replaces it.
  @visibleForTesting
  static List<SentShift> mergeSentFirstPage(
    List<SentShift> previous,
    List<SentShift> page, {
    int? total,
    int limit = sentPollLimit,
  }) {
    if (page.length < limit || (total != null && total <= page.length)) {
      return page;
    }
    final last = page.last;
    final ids = {for (final row in page) row.id};
    bool below(SentShift row) {
      final a = row.submittedAt, b = last.submittedAt;
      if (a == null || b == null) return false;
      final byTime = a.compareTo(b);
      return byTime < 0 || (byTime == 0 && row.id.compareTo(last.id) < 0);
    }

    return [
      ...page,
      for (final row in previous)
        if (!ids.contains(row.id) && below(row)) row,
    ];
  }

  static Map<String, int> _counts(Map counts) => {
    for (final e in counts.entries)
      if (e.value is num) e.key as String: (e.value as num).toInt(),
  };

  /// A background or silent refresh failed while data is on screen: keep it
  /// and say so (non-blocking). A permission change (403) still clears every
  /// list — sensitive records are never kept after the scope changed.
  bool refreshFailed = false;

  /// How many times [permissionLost] cleared the lists: the shell closes
  /// every screen opened over a tab when it changes, so no screen keeps its
  /// own copy of what was read before the refusal.
  int permissionLosses = 0;

  void _backgroundFailure(Object e) {
    if (!permissionLost(e)) refreshFailed = true;
  }

  /// BUG-022: a 403 from any Venue Manager read (a full refresh, the Sent
  /// Shifts poll, a tab's own first load, the Reports and History lists)
  /// means the permission or scope changed. Every list goes, the 10 s Sent
  /// Shifts reuse included (see [_clear]), and the screens show the
  /// permission-denied state ([error]); nothing read before the refusal is
  /// shown or reused after it. Reads still in flight are dropped (new
  /// generation), so none of them can put rows back. Returns whether [error]
  /// was a 403; anything else is left to the caller.
  bool permissionLost(Object error) {
    if (_disposed || error is! ApiException || error.statusCode != 403) {
      return false;
    }
    permissionLosses++;
    _generation++;
    _clear(_message(error));
    // The dropped reads never reach their own `loading = false`.
    loading = false;
    notifyListeners();
    return true;
  }

  void _clear(String message) {
    _forgetRecentSent();
    error = message;
    refreshFailed = false;
    events = [];
    offers = [];
    sentShifts = [];
    _sentViewRows.clear();
    sentViewErrors.clear();
    sentCounts = {};
    venues = [];
    jobRoles = [];
    capabilities = {};
    userCount = null;
    currentReportCount = null;
    historyReportCount = null;
    updatedAt = null;
  }

  List<Map<String, dynamic>> venues = [];
  List<Map<String, dynamic>> jobRoles = [];
  int? userCount;
  String? directoryError;

  /// Totals of the server's Reports (`current`) and History (`history`) lists; null until loaded or if unavailable.
  int? currentReportCount;
  int? historyReportCount;
  bool _disposed = false;
  int _generation = 0;
  bool allows(String permission) => capabilities[permission] == true;

  /// Display-only lookup from already-authorized shift/request data. Older
  /// report endpoints do not project the party name; never invent one.
  String? partyNameForShift(String shiftId) {
    final event = events.where((event) => event.id == shiftId).firstOrNull;
    final eventName = (event?.json['partyName'] as String?)?.trim();
    if (eventName?.isNotEmpty == true) return eventName;
    final sent = sentShifts.where((shift) => shift.id == shiftId).firstOrNull;
    return sent?.partyName?.isNotEmpty == true ? sent!.partyName : null;
  }

  ShiftVisualStyle style(VenueEvent event) =>
      ShiftVisualStyle.forShift(event.shiftId);
  List<VenueEvent> get upcoming => events
      .where(
        (e) =>
            e.end.isAfter(DateTime.now()) &&
            e.status != 'completed' &&
            e.status != 'cancelled' &&
            e.status != 'draft',
      )
      .toList();

  /// Presentation filter over server-scoped shifts, never an authorization rule.
  /// Past offers/requests alone are not completed staffing activity.
  List<VenueEvent> history({DateTime? now}) {
    final cutoff = now ?? DateTime.now();
    return events
        .where(
          (e) =>
              !e.end.isAfter(cutoff) &&
              (e.status == 'completed' ||
                  ([
                        'confirmed',
                        'fully_filled',
                        'partially_filled',
                      ].contains(e.status) &&
                      e.filled > 0)),
        )
        .toList()
      ..sort((a, b) => b.end.compareTo(a.end));
  }

  /// Current and upcoming events with at least one confirmed person, live
  /// first then by start. Ended events belong to Reports / History.
  /// Presentation filter over server-scoped shifts, never an authorization rule.
  List<VenueEvent> get confirmedEvents {
    final now = DateTime.now();
    final rows = events
        .where(
          (e) =>
              e.end.isAfter(now) &&
              e.filled > 0 &&
              const {
                'confirmed',
                'fully_filled',
                'partially_filled',
                'in_progress',
              }.contains(e.status),
        )
        .toList();
    rows.sort((a, b) {
      final aLive = a.status == 'in_progress' ? 0 : 1;
      final bLive = b.status == 'in_progress' ? 0 : 1;
      return aLive != bLive ? aLive - bLive : a.start.compareTo(b.start);
    });
    return rows;
  }

  List<OfferSummary> get confirmed =>
      offers.where((o) => o.status == 'manager_confirmed').toList();
  int get confirmedPeople =>
      confirmed.map((o) => o.staffProfileId).toSet().length;
  List<OfferSummary> team(VenueEvent e) =>
      confirmed.where((o) => o.shiftId == e.id).toList();
  bool canSend(VenueEvent e) {
    final current = events.where((record) => record.id == e.id).firstOrNull;
    return !loading &&
        error == null &&
        current != null &&
        allows('offer.send') &&
        current.createdBy == userId &&
        ['open', 'offered', 'partially_filled'].contains(current.status) &&
        current.vacancies > 0 &&
        current.end.isAfter(DateTime.now());
  }

  /// Every page of an offset-paged list (limit 100, within the server's 200
  /// cap). [onFirstPage] receives the first response (e.g. `/shifts/sent`
  /// `counts`).
  ///
  /// A page envelope ends on `hasMore: false`. A route that sends no `hasMore`
  /// ends at `total`. `total` is `null` after page 1 on `GET /offers` (owner
  /// decision 60), so it is never the only signal read. A page with neither
  /// cannot say where the list ends and is refused, never guessed.
  Future<List<Map<String, dynamic>>> all(
    String path, {
    void Function(Map<String, dynamic> response)? onFirstPage,
    bool background = false,
  }) async {
    final result = <Map<String, dynamic>>[];
    for (var page = 1; ; page++) {
      final response = await api.get(
        '$path${path.contains('?') ? '&' : '?'}page=$page&limit=100',
        background: background,
      );
      if (page == 1 && response is Map) {
        onFirstPage?.call(Map<String, dynamic>.from(response));
      }
      final rows = response is List ? response : response['data'] as List;
      result.addAll(rows.cast<Map<String, dynamic>>());
      if (response is List || isLastListPage(response as Map, result.length)) {
        break;
      }
      if (rows.isEmpty) {
        throw StateError('The list changed while loading. Please refresh.');
      }
    }
    return result;
  }

  final SingleFlight _refreshFlight = SingleFlight();
  bool _pendingLoud = false;
  bool _pendingForeground = false;

  /// The FULL refresh (capabilities, every shift/venue/role/offer page, the
  /// Sent Shifts tab on screen, counts) — first load, app resume,
  /// pull-to-refresh and right after the Venue Manager's own mutations. It is
  /// never timer-driven (the Sent Shifts poll reads one page instead).
  ///
  /// One at a time: a call while one is in flight is queued (one follow-up
  /// after it, shared), never dropped and never overlapping.
  ///
  /// `silent: true` — the app-resume refresh already has good data on screen;
  /// flipping `loading` back to `true` flashed every screen built on this
  /// provider back to its loading state on every unlock. A real first load or
  /// a user-initiated action (sending a shift, pull-to-refresh) still shows
  /// loading as before.
  ///
  /// Failure: with data already on screen the lists are KEPT and
  /// [refreshFailed] shows a non-blocking notice; only a load with nothing to
  /// show (or a permission refusal, 403) shows the error page.
  ///
  /// [background]: realtime-driven (`X-Crewflow-Background`); a queued run is
  /// foreground if any caller waiting for it was.
  ///
  /// Owner M2: every call (resume, pull, after the manager's own action, a
  /// realtime event) stops the Sent Shifts reuse until its own read is in.
  Future<void> refresh({bool silent = false, bool background = false}) {
    _forgetRecentSent();
    _pendingLoud |= !silent;
    _pendingForeground |= !background;
    return _refreshFlight.run(_refresh);
  }

  Future<void> _refresh() async {
    final silent = !_pendingLoud;
    final bg = !_pendingForeground;
    _pendingLoud = false;
    _pendingForeground = false;
    if (_disposed) return;
    final generation = ++_generation;
    if (!silent) loading = true;
    // A silent (resume, realtime) refresh after a refusal keeps the
    // permission-denied page until its own answer, never an empty screen.
    if (updatedAt == null && !silent) error = null;
    directoryError = null;
    notifyListeners();
    try {
      final caps = Map<String, dynamic>.from(
        await api.get('/auth/capabilities', background: bg) as Map,
      );
      if (caps['schedule.view'] != true || caps['venue.view'] != true) {
        throw ApiException(403, 'Your account cannot view venue schedules.');
      }
      Map<String, dynamic>? sentMeta;
      final view = sentView;
      final allTicket = _recentSentView('all').begin();
      final viewTicket = view == 'all' ? null : _recentSentView(view).begin();
      final results = await Future.wait([
        all('/shifts', background: bg),
        // Wave 5: `GET /venues` hides archived venues unless asked. Historical
        // shifts at an archived venue must still resolve its name, so fetch
        // them all here and keep only live venues for pickers/directory below.
        all('/venues?includeArchived=true', background: bg),
        all('/job-roles', background: bg),
        all('/offers', background: bg),
        // `counts` come with the first page; no separate count probe.
        all(
          '/shifts/sent?view=all',
          onFirstPage: (r) => sentMeta = r,
          background: bg,
        ),
        if (view != 'all') all('/shifts/sent?view=$view', background: bg),
      ]);
      if (_disposed || generation != _generation) return;
      capabilities = caps;
      venues = results[1].where((v) => !isArchivedVenue(v)).toList();
      jobRoles = results[2];
      final venueNames = {
        for (final v in results[1]) v['id']: v['name'] as String,
      };
      final venueAddresses = {
        for (final v in results[1])
          v['id']: [
            for (final key in ['line1', 'line2', 'city', 'postcode'])
              if (v['address'] is Map &&
                  (v['address'][key] as String?)?.trim().isNotEmpty == true)
                (v['address'][key] as String).trim(),
          ].join(', '),
      };
      final roles = {for (final r in results[2]) r['id']: r['name'] as String};
      events =
          results[0]
              .map(
                (j) => VenueEvent(
                  j,
                  role: roles[j['jobRoleId']] ?? 'Shift',
                  venue: venueNames[j['venueId']] ?? 'Venue unavailable',
                  venueAddress: venueAddresses[j['venueId']] ?? '',
                ),
              )
              .toList()
            ..sort((a, b) => a.start.compareTo(b.start));
      ShiftVisualStyle.registerGroup(events.map((event) => event.shiftId));
      offers = results[3].map(OfferSummary.fromJson).toList();
      sentShifts = results[4].map(SentShift.fromJson).toList();
      // Other tabs re-load when opened again; the one on screen is fresh (a
      // tab selected while this refresh ran keeps what it loaded itself).
      final selectedMeanwhile = sentView == view
          ? null
          : _sentViewRows[sentView];
      _sentViewRows.clear();
      sentViewErrors.clear();
      if (view != 'all') {
        _sentViewRows[view] = results[5].map(SentShift.fromJson).toList();
      }
      if (selectedMeanwhile != null) {
        _sentViewRows[sentView] = selectedMeanwhile;
      }
      sentCounts = _counts((sentMeta?['counts'] as Map?) ?? const {});
      userCount = null;
      if (allows('staff.view')) {
        try {
          final response = await api.get(
            '/staff/venue-directory?limit=1',
            background: bg,
          );
          if (_disposed || generation != _generation) return;
          userCount = response['total'] as int;
        } catch (e) {
          // BUG-022: a refusal (or this refresh being dropped meanwhile)
          // ends it here; it never goes on to clear [error].
          if (_disposed || generation != _generation || permissionLost(e)) {
            return;
          }
          directoryError = _message(e);
        }
      }
      if (allows('report.view')) {
        try {
          final counts = await Future.wait([
            loadReports('current', limit: 1, background: bg),
            loadReports('history', limit: 1, background: bg),
          ]);
          if (_disposed || generation != _generation) return;
          currentReportCount = counts[0].total;
          historyReportCount = counts[1].total;
        } catch (e) {
          if (_disposed || generation != _generation || permissionLost(e)) {
            return;
          }
          currentReportCount = null;
          historyReportCount = null;
        }
      }
      if (_disposed || generation != _generation) return;
      error = null;
      refreshFailed = false;
      updatedAt = DateTime.now();
      _recentSentView('all').loaded(allTicket);
      if (viewTicket != null) _recentSentView(view).loaded(viewTicket);
    } catch (e) {
      if (!_disposed && generation == _generation) {
        _forgetRecentSent();
        if (updatedAt == null) {
          _clear(_message(e));
        } else {
          // Keeps the last good data (or, on 403, clears it: do not retain
          // sensitive records after scope/permission changes).
          _backgroundFailure(e);
        }
      }
    } finally {
      if (!_disposed && generation == _generation) {
        loading = false;
        notifyListeners();
      }
    }
  }

  /// [startAt]/[endAt] (real UTC instants) ask the server to attach a real,
  /// bulk-computed `available` flag per row (see `AvailabilityService`) —
  /// omit both to get the directory with no availability field, matching
  /// the endpoint's own default shape. [excludeShiftId] is for editing an
  /// already-published shift, so its own existing assignment doesn't make
  /// its own staff appear unavailable for it. [tag] is `favourite` or
  /// `emergency` (server-side filter over this VM's own tags).
  Future<({List<DirectoryUser> users, int total})> searchUsers(
    String query,
    int page, {
    String? status,
    String? tag,
    DateTime? startAt,
    DateTime? endAt,
    String? excludeShiftId,
  }) async {
    assert(tag == null || tag == 'favourite' || tag == 'emergency');
    final response = await api.get(
      '/staff/venue-directory?q=${Uri.encodeQueryComponent(query)}&page=$page&limit=30'
      '${status == null ? '' : '&status=${Uri.encodeQueryComponent(status)}'}'
      '${tag == null ? '' : '&tag=${Uri.encodeQueryComponent(tag)}'}'
      '${startAt == null ? '' : '&startAt=${Uri.encodeQueryComponent(startAt.toUtc().toIso8601String())}'}'
      '${endAt == null ? '' : '&endAt=${Uri.encodeQueryComponent(endAt.toUtc().toIso8601String())}'}'
      '${excludeShiftId == null ? '' : '&excludeShiftId=${Uri.encodeQueryComponent(excludeShiftId)}'}',
    );
    final users = (response['data'] as List)
        .map((j) => DirectoryUser.fromJson(j as Map<String, dynamic>))
        .toList();
    // A missing total ends paging at this page instead of throwing.
    return (
      users: users,
      total: (response['total'] as num?)?.toInt() ?? users.length,
    );
  }

  /// 404 when the staff member is not (or no longer) assigned to this VM —
  /// callers surface that as "no longer assigned", never as a stale profile.
  Future<VenueStaffProfile> fetchStaffProfile(String staffId) async {
    final json = await api.get(
      '/staff/venue-directory/${Uri.encodeComponent(staffId)}',
    );
    return VenueStaffProfile.fromJson(Map<String, dynamic>.from(json as Map));
  }

  /// Sends only the tag(s) being changed; returns the server's confirmed
  /// state, which is what the UI then renders.
  Future<({bool isFavourite, bool isEmergency})> setStaffTags(
    String staffId, {
    bool? favourite,
    bool? emergency,
  }) async {
    if (favourite == null && emergency == null) {
      throw ArgumentError('setStaffTags needs favourite and/or emergency.');
    }
    final response = await api.patch(
      '/staff/venue-directory/${Uri.encodeComponent(staffId)}/tags',
      body: {'favourite': ?favourite, 'emergency': ?emergency},
    );
    return (
      isFavourite: response['isFavourite'] == true,
      isEmergency: response['isEmergency'] == true,
    );
  }

  Future<List<Map<String, dynamic>>> send(
    VenueEvent event,
    Set<String> staffIds,
  ) async {
    if (!canSend(event) || staffIds.isEmpty || staffIds.length > 100) {
      throw ApiException(
        403,
        'Offer sending is not available for this selection.',
      );
    }
    final response = await api.post(
      '/shifts/${event.id}/offers/bulk',
      body: {'staffProfileIds': staffIds.toList()},
    );
    final results = (response['results'] as List).cast<Map<String, dynamic>>();
    await refresh();
    return results;
  }

  /// Real, on-demand fetch — deliberately not part of `refresh()`'s bulk
  /// load, since per-staff attendance detail for every shift would be far
  /// more data than the roster view needs; only fetched when a Venue
  /// Manager actually opens a shift's report.
  Future<ShiftReportDetail> loadReport(
    String shiftId, {
    bool background = false,
  }) async {
    final json =
        await api.get(
              '/attendance/report/shift/$shiftId',
              background: background,
            )
            as Map<String, dynamic>;
    return ShiftReportDetail.fromJson(json);
  }

  /// One sent request (`GET /shifts/sent/:id`, scoped server-side to this
  /// Venue Manager's own requests in their venues; 404 otherwise). Works for
  /// expired requests too, which the All list never contains.
  Future<SentShift> loadSentShift(String shiftId) async => SentShift.fromJson(
    Map<String, dynamic>.from(
      await api.get('/shifts/sent/${Uri.encodeComponent(shiftId)}') as Map,
    ),
  );

  /// The offers of ONE sent request, for its detail screen. The full refresh
  /// reads `/offers` with no date filter, which the server windows for a
  /// Venue Manager to seats starting at most 90 days ago (M3). A request
  /// older than that has its offers missing from [offers]: then they are read
  /// with an explicit seat-date filter around the request (an explicit filter
  /// replaces the window; the server still scopes it to this manager's
  /// venues) and only this shift's are kept. Display only: the server decides
  /// every action.
  Future<List<OfferSummary>> offersForSentShift(SentShift shift) async {
    final listed = offers.where((o) => o.shiftId == shift.id).toList();
    final listedStaff = listed.map((o) => o.staffProfileId).toSet().length;
    if (listedStaff >= shift.count('sent')) return listed;
    String day(DateTime d) => d.toUtc().toIso8601String().substring(0, 10);
    // Two days either side: a seat's own window can differ from the request's.
    final from = day(shift.start.subtract(const Duration(days: 2)));
    final to = day(shift.end.add(const Duration(days: 2)));
    final rows = await all('/offers?shiftDateFrom=$from&shiftDateTo=$to');
    return rows
        .map(OfferSummary.fromJson)
        .where((o) => o.shiftId == shift.id)
        .toList();
  }

  /// The confirmed seats of ONE shift. With `report.view` they come from the
  /// shift report (assignment-level, with real attendance); a report for a
  /// different shift is refused rather than shown under this shift's header.
  /// Without it, from this shift's `manager_confirmed` offers (no attendance).
  /// [shiftOffers] (from [offersForSentShift]) replaces the windowed list.
  Future<ShiftRoster> loadRoster(
    String shiftId, {
    List<OfferSummary>? shiftOffers,
  }) async {
    if (!allows('report.view')) {
      return ShiftRoster.fromOffers(shiftId, shiftOffers ?? offers);
    }
    final report = await loadReport(shiftId);
    if (report.shiftId != shiftId) {
      throw StateError('The report returned belongs to another shift.');
    }
    return ShiftRoster.fromReport(report);
  }

  /// One of `clockInAt`/`clockOutAt`/`breakMinutes` — the only three fields
  /// a Venue Manager can correct (`CorrectAttendanceDto` on the server).
  /// `reason` is required server-side (`@MinLength(10)`) and every
  /// correction is audited — see `AttendanceService.correct`.
  /// [confirmUnusualClockIn] is sent (as `true`) only after the manager
  /// pressed Confirm on the "Unusual clock-in time" warning, which the server
  /// asks for with 409 `CLOCK_IN_CONFIRMATION_REQUIRED`.
  Future<void> correctAttendance(
    String attendanceId, {
    required String field,
    required String newValue,
    required String reason,
    bool confirmUnusualClockIn = false,
  }) => api.post(
    '/attendance/$attendanceId/correct',
    body: {
      'field': field,
      'newValue': newValue,
      'reason': reason,
      if (confirmUnusualClockIn) 'confirmUnusualClockIn': true,
    },
  );

  /// Completes one seat's ATTENDANCE review (server `POST .../attendance-review`, `attendance.edit`). The server refuses
  /// (409) while the staff member is still clocked in or their clock-out is missing, and after finalisation; on success
  /// it returns the authoritative report, which the caller renders instead of any local guess.
  Future<ShiftReportDetail> reviewAttendance(
    String shiftId,
    String staffProfileId,
  ) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/attendance-review',
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// "Record attendance" for one seat (server `POST .../record-attendance`, `attendance.edit`): verified actual times as
  /// absolute instants, the break, a reason code (+ explanation) and the `attendanceVersion` last read. The server
  /// validates, computes worked minutes and pay, stores it as manager-entered and returns the authoritative report; it
  /// never marks the review complete.
  Future<ShiftReportDetail> recordAttendance(
    String shiftId,
    String staffProfileId, {
    DateTime? clockInAt,
    DateTime? clockOutAt,
    int? breakMinutes,
    required String reasonCode,
    String? reasonNote,
    String? expectedVersion,
    bool confirmUnusualClockIn = false,
  }) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/record-attendance',
      body: {
        if (clockInAt != null) 'clockInAt': clockInAt.toUtc().toIso8601String(),
        if (clockOutAt != null)
          'clockOutAt': clockOutAt.toUtc().toIso8601String(),
        'breakMinutes': ?breakMinutes,
        'reasonCode': reasonCode,
        if (reasonNote != null && reasonNote.trim().isNotEmpty)
          'reasonNote': reasonNote.trim(),
        'expectedVersion': ?expectedVersion,
        // Only after Confirm on "Unusual clock-in time" (server 409 CLOCK_IN_CONFIRMATION_REQUIRED).
        if (confirmUnusualClockIn) 'confirmUnusualClockIn': true,
      },
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// Live clock-in ON BEHALF of a checked-in staff member (server `POST .../clock-in-on-behalf`, `attendance.edit`):
  /// a reason of at least 10 words; the server records the manager, the reason and its own time, and returns the
  /// authoritative report.
  Future<ShiftReportDetail> clockInOnBehalf(
    String shiftId,
    String staffProfileId, {
    required String reason,
  }) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/clock-in-on-behalf',
      body: {'reason': reason.trim()},
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// Live clock-out ON BEHALF (server `POST .../clock-out-on-behalf`). Refused at geofence-enforcing venues
  /// (`PRESENCE_EVIDENCE_REQUIRED`): the clock-out is then recorded through Record attendance after the shift.
  Future<ShiftReportDetail> clockOutOnBehalf(
    String shiftId,
    String staffProfileId, {
    required String reason,
  }) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/clock-out-on-behalf',
      body: {'reason': reason.trim()},
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// "Confirm no-show" (server `POST .../confirm-no-show`): the manager's explicit decision; refused (409) when any
  /// attendance exists, too early, or after finalisation.
  Future<ShiftReportDetail> confirmNoShow(
    String shiftId,
    String staffProfileId,
  ) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/confirm-no-show',
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// Reopens a confirmed no-show back to "Attendance missing" (server `POST .../reopen-no-show`, reason required, audited).
  Future<ShiftReportDetail> reopenNoShow(
    String shiftId,
    String staffProfileId, {
    required String reason,
  }) async {
    final json = await api.post(
      '/attendance/report/shift/$shiftId/staff/$staffProfileId/reopen-no-show',
      body: {'reason': reason},
    );
    return ShiftReportDetail.fromJson(json as Map<String, dynamic>);
  }

  /// Fast/synchronous on the server — flips attendance to `approved` and
  /// marks the report finalised, but never blocks on PDF/email (those are
  /// the worker's job on its next tick). 409s (e.g. someone still clocked
  /// in) surface via the thrown `ApiException`.
  /// Typed sign-off: the server records the signer and time itself (`finalised_by` / `finalised_at`).
  Future<void> finaliseReport(
    String shiftId, {
    required String signedOffName,
    required bool breakConfirmed,
  }) => api.patch(
    '/attendance/report/shift/$shiftId/finalise',
    body: {'signedOffName': signedOffName, 'breakConfirmed': breakConfirmed},
  );

  /// Reports (`current`) / History (`history`) — filtered server-side against DB time (five-hour policy).
  Future<({List<ReportSummary> rows, int total})> loadReports(
    String bucket, {
    int page = 1,
    int limit = 30,
    bool background = false,
  }) async {
    assert(bucket == 'current' || bucket == 'history');
    final json =
        await api.get(
              '/attendance/report/shifts?bucket=$bucket&page=$page&limit=$limit',
              background: background,
            )
            as Map<String, dynamic>;
    final rows = (json['data'] as List)
        .map((r) => ReportSummary.fromJson(r as Map<String, dynamic>))
        .toList();
    // A missing total ends paging at this page instead of throwing.
    return (rows: rows, total: (json['total'] as num?)?.toInt() ?? rows.length);
  }

  Future<({StaffReview? review, bool editable})> loadReview(
    String shiftId,
    String staffProfileId,
  ) async {
    final json =
        await api.get(
              '/attendance/report/shift/$shiftId/reviews/$staffProfileId',
            )
            as Map<String, dynamic>;
    return (
      review: json['review'] == null
          ? null
          : StaffReview.fromJson(json['review'] as Map<String, dynamic>),
      editable: json['editable'] as bool? ?? false,
    );
  }

  Future<StaffReview> saveReview(
    String shiftId,
    String staffProfileId, {
    required Map<String, int> ratings,
    String? feedback,
  }) async {
    final json = await api.put(
      '/attendance/report/shift/$shiftId/reviews/$staffProfileId',
      body: {
        ...ratings,
        if (feedback != null && feedback.trim().isNotEmpty)
          'feedback': feedback,
      },
    );
    return StaffReview.fromJson(json as Map<String, dynamic>);
  }

  /// A report PDF through `GET /files/:id/download` (ReportFilePolicy-authorised; a presigned storage redirect is
  /// followed without the bearer token — see `ApiClient.downloadFile`).
  Future<DownloadedFile> downloadReportDocument(String fileId) =>
      api.downloadFile('/files/$fileId/download');

  static String _message(Object e) => userMessageFor(
    e,
    fallback: 'Unable to load venue data. Please try again.',
  );
  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

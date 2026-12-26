import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';

import '../../core/api/api_client.dart';
import '../../core/api/attendance_messages.dart';
import '../../core/models/attendance.dart';
import '../../core/models/offer.dart';
import '../../core/polling/keyset_pages.dart';
import '../../core/polling/recent_read.dart';
import '../../core/services/location_service.dart';
import '../../core/offline_sync/offline_entry.dart';
import '../../core/offline_sync/offline_messages.dart';
import '../../core/offline_sync/offline_sync_controller.dart';
import 'shift_team_member.dart';

/// Real Clock In/Out state — every timestamp displayed comes from the
/// backend's own `clockInAt`/`clockOutAt`/`workedMinutes`/`earnedPence`,
/// never computed or guessed client-side. `active` is restored from `GET
/// /attendance/me/active` on construction (and whenever `refreshActive()` is
/// called, e.g. on app resume) — this is what makes the live timer survive
/// an app kill/reopen without resetting to `00:00:00`.
class AttendanceProvider extends ChangeNotifier {
  /// [clock]: the monotonic clock of the M2 reuse window (tests only).
  AttendanceProvider(
    this._api, {
    OfflineSyncController? offline,
    Duration Function()? clock,
  }) : _offline = offline,
       _recentHistory = RecentRead(_api, clock: clock),
       _recentTeam = RecentRead(_api, clock: clock) {
    // M4: once the server acknowledges saved punches, re-read the real attendance (server timer, history).
    offline?.onApplied = _onOfflineApplied;
    refreshActive();
  }

  void _onOfflineApplied() {
    if (_disposed) return;
    _forgetRecent();
    unawaited(refreshActive(silent: true));
    unawaited(loadHistory(silent: true));
  }

  final ApiClient _api;

  /// M4 offline queue (DESIGN §3; null for every presentation but staff, and in tests that do not need it). It only
  /// ever queues when every switch in `offline_config.dart` is on, which none is today (owner HARD RULE).
  final OfflineSyncController? _offline;
  OfflineSyncController? get offline => _offline;

  /// The punch the last Check In / Clock In / Clock Out saved on this phone instead of sending (null after a
  /// server-confirmed action or an error). Never treated as confirmed: no timer runs from it (D10).
  QueuedPunch? lastQueued;

  /// The shift a Clock Out applies to: the server's open attendance, else a clock-in still saved on this phone.
  String? get clockOutShiftId =>
      active?.shiftId ?? _offline?.pendingClockInShiftId;

  /// [background]: the Teams screen's timer refresh (`X-Crewflow-Background`).
  ///
  /// [reuseRecent] (owner M2: the clock screen opening): the team of
  /// [shiftId] read less than 10 s ago is returned without a request (see
  /// [RecentRead]). Every other read is sent, and stops that reuse.
  Future<List<ShiftTeamMember>> loadTeam(
    String shiftId, {
    bool background = false,
    bool reuseRecent = false,
  }) async {
    final cached = _team;
    if (reuseRecent) {
      if (cached != null && cached.shiftId == shiftId) {
        if (_recentTeam.isFresh) return List.of(cached.rows);
      }
    } else {
      _recentTeam.invalidate();
    }
    // Other people's rows are kept only while they may be reused.
    if (!_recentTeam.isFresh) _team = null;
    final ticket = _recentTeam.begin();
    final List<dynamic> response;
    try {
      response =
          await _api.get(
                '/attendance/me/shift/${Uri.encodeComponent(shiftId)}/team',
                background: background,
              )
              as List<dynamic>;
    } catch (_) {
      _recentTeam.invalidate();
      _team = null;
      rethrow;
    }
    final rows = response
        .map((row) => ShiftTeamMember.fromJson(row as Map<String, dynamic>))
        .toList();
    if (!_disposed && _recentTeam.loaded(ticket)) {
      _team = (shiftId: shiftId, rows: List.unmodifiable(rows));
    }
    return rows;
  }

  /// Owner M2: when the history and the last team read were just loaded
  /// (memory only, gone with this provider at sign-out or a user switch).
  /// [_team] (other people's names and times) is kept only until the next
  /// team read, any attendance read or action, or sign-out, whichever is
  /// first, and is reused only within the window.
  final RecentRead _recentHistory;
  final RecentRead _recentTeam;
  ({String shiftId, List<ShiftTeamMember> rows})? _team;

  /// The person's own attendance action (check-in, clock-in/out, also one
  /// only saved on this phone) or its result: nothing read before it is
  /// reused. Its POST already does this ([ApiClient.writeGeneration]); this
  /// also covers a punch saved offline, which sends nothing.
  void _forgetRecent() {
    _recentHistory.invalidate();
    _recentTeam.invalidate();
    _team = null;
  }

  AttendanceSummary? active;
  List<AttendanceSummary> history = [];
  static const historyPageSize = 200;
  int _activeSequence = 0;
  int _historySequence = 0;
  bool _disposed = false;

  /// Audit F4: the latest `/attendance/me/active` and history reads still in
  /// flight. An automatic caller (`joinInFlight`: timer, resume, realtime)
  /// shares one instead of sending another. Every other read starts at once,
  /// never queued behind a slow poll, and is never shared, so the person's
  /// own refresh always sends its own unmarked request, and a read after
  /// their clock-in or clock-out always starts after it. Only the most
  /// recently started read of each is applied (the sequences); a clock-out
  /// or geofence clock-out also drops the active read in flight.
  Future<void>? _activeRead;
  Future<void>? _historyRead;

  /// One read queued behind the read in flight, shared by every event-driven
  /// caller meanwhile (`afterInFlight`): an event says something changed
  /// just now, so a read sent before it will not do. N events cost at most
  /// two reads.
  Future<void>? _activeTrailing;
  Future<void>? _historyTrailing;

  /// Whether the history read in flight walks every page: a read that
  /// supersedes it walks every page too, so pull-to-refresh is never
  /// downgraded to a first page by a later read.
  bool _historyReadFull = false;

  /// Owner M5: whether the whole history has been walked once this session
  /// (this provider lives for one signed-in session). Until then every read
  /// is a full walk; after it, an ordinary read takes the first page and
  /// merges it in, and only pull-to-refresh (`full: true`) walks again.
  bool _historyComplete = false;

  /// The error of the last `/attendance/me/active` read (null after a
  /// success), for pollers' backoff.
  Object? lastActiveFailure;
  bool isLoadingActive = true;
  bool isLoadingHistory = false;
  bool isBusy = false;
  String? errorMessage;
  String? errorCode;
  String? activeLoadError;
  String? historyLoadError;

  /// The backend's clock at the moment `GET /attendance/me/active` last
  /// responded — the mobile timer and any "clock-in opens at..." countdown
  /// must always anchor to this, never `DateTime.now()` (CLAUDE.md: never
  /// trust the device clock). `null` until the first successful load.
  DateTime? serverNow;
  int? clockInEarlyMinutes;
  final Stopwatch _sinceServerTime = Stopwatch();
  DateTime? get trustedNow => serverNow?.add(_sinceServerTime.elapsed);

  /// `locationEvidence` from `GET /attendance/me/active`: what a location fix
  /// must satisfy at a geofence-enforcing venue. Pre-check only.
  LocationEvidenceLimits? locationEvidence;

  /// The server's Check In state per shift (from GET/POST check-in). Wins
  /// over the offer's own fields, which can be a poll behind.
  final Map<String, CheckInState> checkIns = {};

  /// Server time of [offer]'s Check In, or null.
  DateTime? checkedInAt(OfferSummary offer) =>
      checkIns[offer.shiftId]?.checkedInAt ?? offer.checkedInAt;

  bool checkInRequired(OfferSummary offer) =>
      checkIns[offer.shiftId]?.checkInRequired ?? offer.checkInRequired;

  /// The booking needs a Check In before Clock In and has none yet. Bookings
  /// made before Check In shipped (`checkInRequired: false`) keep the old flow.
  bool needsCheckIn(OfferSummary offer) =>
      checkInRequired(offer) &&
      checkedInAt(offer) == null &&
      _offline?.pendingFor(offer.shiftId, OfflinePunchType.checkIn) == null;

  /// Whether the shift's venue requires location: the check-in state first,
  /// then the offer. Null = unknown (older server) → the caller keeps the
  /// previous behaviour and asks for location.
  bool? geofenceEnforced(String shiftId, {OfferSummary? offer}) =>
      checkIns[shiftId]?.geofenceEnforced ?? offer?.geofenceEnforced;

  void _anchor(String? serverNowRaw) {
    final parsed = serverNowRaw == null
        ? null
        : DateTime.tryParse(serverNowRaw);
    if (parsed == null) return;
    serverNow = parsed;
    _sinceServerTime
      ..reset()
      ..start();
  }

  /// A fix the server would certainly refuse is explained without a request.
  bool _rejectFix(LocationFix? fix) {
    final limits = locationEvidence;
    if (fix == null || limits == null) return false;
    final now = trustedNow;
    String? code;
    if (fix.accuracyM > limits.maxAccuracyM) {
      code = 'LOCATION_ACCURACY_TOO_LOW';
    } else if (now != null &&
        now.difference(fix.capturedAt).inSeconds > limits.maxAgeSeconds) {
      code = 'LOCATION_STALE';
    }
    if (code == null) return false;
    errorCode = code;
    errorMessage = AttendanceMessages.staff[code];
    notifyListeners();
    return true;
  }

  void _fail(Object error) {
    errorMessage = AttendanceMessages.forStaff(error);
    errorCode = error is ApiException ? error.code : null;
  }

  /// M4 (DESIGN §3.1, D17): decided once per tap, before the online request. When offline mode may queue, the tap
  /// gets an idempotency key that the online request carries as `Idempotency-Key` and a queued fallback reuses. When
  /// earlier punches are still waiting on this phone, this one is saved behind them instead of going online first,
  /// so the server receives them in order. With offline mode off (today, everywhere) there is no key and no header:
  /// the request is exactly what it was before M4.
  _OfflineAttempt _offlineAttempt(String? shiftId) {
    final offline = _offline;
    if (offline == null || shiftId == null || !offline.mayQueue) {
      return const _OfflineAttempt(null, saveFirst: false);
    }
    return _OfflineAttempt(
      offline.newIdempotencyKey(),
      saveFirst: offline.hasUnsent,
      displayAt: trustedNow,
    );
  }

  /// Security review L5: an online punch should not overtake punches still saved on this phone. When it cannot be
  /// saved behind them (offline mode now off, ticket expired, no device key), the saved ones are sent first.
  ///
  /// Re-review M: this must never stop online punching. It holds the punch back ONLY when that send found genuinely no
  /// connection (so the online request would fail too, and the message is clearer). A flag-off build (which never
  /// sends), a sync route answering 5xx / 403 / 404 / 429, an entry the server left unanswered, or any other failure
  /// lets the punch go online: the server decides, and a punch arriving out of order can only pay less (D3).
  Future<bool> _blockedByUnsent() async {
    final offline = _offline;
    if (offline == null ||
        !offline.hasUnsent ||
        offline.mayQueue ||
        !offline.canSend) {
      return false;
    }
    await offline.syncNow(userInitiated: true);
    if (!offline.hasUnsent || !offline.lastSyncHadNoNetwork) return false;
    errorMessage = OfflineMessages.sendSavedFirst;
    errorCode = 'OFFLINE_UNSENT';
    return true;
  }

  /// Saves the punch on this phone (never shown as confirmed). Always returns false: only a server answer is a
  /// success. A refused capture shows why (or the original connection error when offline mode is simply off).
  Future<bool> _saveOffline(
    _OfflineAttempt attempt,
    OfflinePunchType type,
    String shiftId, {
    String? qrToken,
    LocationFix? location,
  }) async {
    final result = await _offline!.capture(
      type: type,
      shiftId: shiftId,
      idempotencyKey: attempt.key!,
      activeShiftId: active?.shiftId,
      qrToken: qrToken,
      location: location,
      displayAt: attempt.displayAt,
    );
    if (result.queued) {
      lastQueued = result.punch;
      errorMessage = null;
      errorCode = null;
    } else {
      lastQueued = null;
      errorMessage = result.message ?? ApiMessages.offline;
      errorCode = 'OFFLINE_NOT_SAVED';
    }
    return false;
  }

  /// `GET /attendance/me/shift/:shiftId/check-in`. Silent: a failure keeps
  /// whatever was known (the offer's own fields still apply).
  ///
  /// [background]: the re-read that is part of the clock screen's resume
  /// refresh (`X-Crewflow-Background`).
  Future<CheckInState?> loadCheckIn(
    String shiftId, {
    bool background = false,
  }) async {
    try {
      final data =
          await _api.get(
                '/attendance/me/shift/${Uri.encodeComponent(shiftId)}/check-in',
                background: background,
              )
              as Map<String, dynamic>;
      final state = CheckInState.fromJson(data);
      checkIns[shiftId] = state;
      notifyListeners();
      return state;
    } catch (_) {
      return null;
    }
  }

  /// Staff Check In — arrival evidence, never worked time. Success is shown
  /// only after the server answers; a repeat returns the original check-in
  /// (`alreadyCheckedIn`). [location] is sent only when the venue enforces
  /// its geofence (the caller never asks for location otherwise).
  Future<bool> checkIn(
    String shiftId, {
    LocationFix? location,
    String? qrToken,
  }) async {
    if (isBusy) return false;
    errorMessage = null;
    errorCode = null;
    if (_rejectFix(location)) return false;
    isBusy = true;
    lastQueued = null;
    _forgetRecent();
    notifyListeners();
    final attempt = _offlineAttempt(shiftId);
    try {
      if (await _blockedByUnsent()) return false;
      if (attempt.saveFirst) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.checkIn,
          shiftId,
          qrToken: qrToken,
          location: location,
        );
      }
      final data =
          await _api.post(
                '/attendance/check-in',
                body: {
                  'shiftId': shiftId,
                  ...?location?.toJson(),
                  'qrToken': ?qrToken,
                },
                headers: attempt.headers,
              )
              as Map<String, dynamic>;
      checkIns[shiftId] = CheckInState.fromJson(data);
      _anchor(data['serverNow'] as String?);
      return true;
    } catch (e) {
      if (attempt.queueable && isNoResponseFailure(e)) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.checkIn,
          shiftId,
          qrToken: qrToken,
          location: location,
        );
      }
      _fail(e);
      return false;
    } finally {
      isBusy = false;
      notifyListeners();
    }
  }

  StreamSubscription<Position>? _geofenceSub;

  /// `silent: true` is for a refresh the user never asked for and has no
  /// reason to see — the 30s background reconcile and the app-resume
  /// refresh (`app_shell.dart`, `schedule_clock_screen.dart`) both already
  /// have good data on screen; flipping `isLoadingActive` back to `true` for
  /// those made Home/Clock flash back to their loading skeleton every ~30s
  /// and on every unlock, exactly mirroring `OffersProvider.load`'s own
  /// `silent` parameter and the same bug class fixed on the web Users table
  /// (`isFetching` driving a visible loading state for an invisible
  /// background poll). A real first load, pull-to-refresh's own spinner
  /// already being visible, or an explicit "Retry" tap should still show it.
  ///
  /// [background]: AppShell's timer reconcile (`X-Crewflow-Background`). Only
  /// the most recently started read is applied, so a slow poll can never
  /// overwrite the state a clock-in/out just reloaded.
  ///
  /// [joinInFlight] (timer, resume): share the read in flight; the returned
  /// future waits for any newer read that superseded it, so a poller reads
  /// the outcome ([lastActiveFailure]) of the read that was applied.
  /// [afterInFlight] (a realtime event): one read after the read in flight.
  Future<void> refreshActive({
    bool silent = false,
    bool background = false,
    bool joinInFlight = false,
    bool afterInFlight = false,
  }) {
    // M2: any attendance re-read (an event, a notification tap's reconcile,
    // a poll, pull-to-refresh) means the team read just now may be stale.
    _recentTeam.invalidate();
    _team = null;
    final inFlight = _activeRead;
    if (joinInFlight && inFlight != null) return _settled(inFlight);
    // Background callers only: the person's own read always sends its own.
    if (afterInFlight && background && inFlight != null) {
      return _activeTrailing ??= inFlight
          .then<void>((_) {}, onError: (Object _) {})
          .then((_) {
            _activeTrailing = null;
            if (_disposed) return null;
            return refreshActive(silent: true, background: background);
          });
    }
    final sequence = ++_activeSequence;
    if (!silent) {
      isLoadingActive = true;
      notifyListeners();
    }
    late final Future<void> read;
    read = _readActive(sequence, background: background).whenComplete(() {
      if (identical(_activeRead, read)) _activeRead = null;
    });
    return joinInFlight ? _settled(_activeRead = read) : _activeRead = read;
  }

  /// [read], then any newer `/attendance/me/active` read that superseded it.
  Future<void> _settled(Future<void> read) async {
    await read;
    final newer = _activeRead;
    if (newer != null && !identical(newer, read)) await _settled(newer);
  }

  /// After the person's clock-out (or a geofence auto clock-out) the server
  /// state changed: a read sent before it must neither apply nor be joined.
  void _supersedeActiveReads() {
    ++_activeSequence;
    _activeRead = null;
    // The dropped read would have cleared it.
    isLoadingActive = false;
  }

  Future<void> _readActive(int sequence, {required bool background}) async {
    try {
      final fetch = Stopwatch()..start();
      final data =
          await _api.get('/attendance/me/active', background: background)
              as Map<String, dynamic>;
      fetch.stop();
      if (_disposed || sequence != _activeSequence) return;
      // M4: the offline switch and ticket (DESIGN §3.1, §4.2). Off unless the server says exactly `true`.
      final offline = _offline;
      if (offline != null) {
        try {
          await offline.ingestActive(data, fetchDuration: fetch.elapsed);
        } catch (_) {
          // Never blocks the attendance read; capture re-checks everything.
        }
        if (_disposed || sequence != _activeSequence) return;
      }
      final attendanceJson = data['attendance'] as Map<String, dynamic>?;
      active = attendanceJson == null
          ? null
          : AttendanceSummary.fromJson(attendanceJson);
      final serverNowRaw = data['serverNow'] as String?;
      final early = data['clockInEarlyMinutes'];
      clockInEarlyMinutes = early is int && early >= 0 ? early : null;
      locationEvidence =
          LocationEvidenceLimits.maybe(data['locationEvidence']) ??
          locationEvidence;
      _anchor(serverNowRaw);
      activeLoadError = null;
      lastActiveFailure = null;
      // Restores geofence monitoring across an app kill/reopen while a
      // shift is still live — mirrors how the timer itself survives restart
      // by re-deriving from the server rather than local state.
      if (active != null) {
        startGeofenceMonitoring();
      } else {
        stopGeofenceMonitoring();
      }
    } catch (e) {
      if (_disposed || sequence != _activeSequence) return;
      activeLoadError = 'Could not check attendance. Please try again.';
      lastActiveFailure = e;
      // A failed restore leaves `active` as-is rather than clearing a
      // possibly-still-valid state on a transient network error.
    } finally {
      if (!_disposed && sequence == _activeSequence) {
        isLoadingActive = false;
        notifyListeners();
      }
    }
  }

  /// `silent: true` — see `refreshActive`'s own doc comment; same reasoning,
  /// since `isLoadingHistory` feeds the same loading-state checks.
  ///
  /// [background]: a realtime-driven reload (`X-Crewflow-Background`).
  /// [joinInFlight]: automatic callers share the read in flight (F4).
  /// [full]: walk every page (pull-to-refresh). Owner M5: otherwise, once the
  /// whole history was walked this session, only the first page is read and
  /// merged in (same ids replaced, older rows kept, server order).
  /// [afterInFlight] (a realtime event): one read after the read in flight.
  ///
  /// [reuseRecent] (owner M2: a screen opening, a tab switch): when the
  /// history was just loaded (less than 10 s ago, nothing written or
  /// invalidated since; see [RecentRead]) no request is sent. Every other call
  /// (pull-to-refresh, after an action, a realtime event, resume) reads as
  /// before and stops that reuse until its own read is applied.
  Future<void> loadHistory({
    bool silent = false,
    bool background = false,
    bool joinInFlight = false,
    bool afterInFlight = false,
    bool full = false,
    bool reuseRecent = false,
  }) {
    if (reuseRecent && !full) {
      if (_recentHistory.isFresh) return Future<void>.value();
    } else {
      _recentHistory.invalidate();
    }
    final inFlight = _historyRead;
    if (joinInFlight && inFlight != null) return inFlight;
    // Background callers only: the person's own read always sends its own.
    if (afterInFlight && background && inFlight != null && !full) {
      return _historyTrailing ??= inFlight
          .then<void>((_) {}, onError: (Object _) {})
          .then((_) {
            _historyTrailing = null;
            if (_disposed) return null;
            return loadHistory(silent: true, background: background);
          });
    }
    final walk =
        full || !_historyComplete || (inFlight != null && _historyReadFull);
    final sequence = ++_historySequence;
    if (!silent) {
      isLoadingHistory = true;
      notifyListeners();
    }
    final ticket = _recentHistory.begin();
    late final Future<void> read;
    read = _readHistory(sequence, ticket, background: background, full: walk)
        .whenComplete(() {
          if (identical(_historyRead, read)) _historyRead = null;
        });
    _historyReadFull = walk;
    return _historyRead = read;
  }

  Future<void> _readHistory(
    int sequence,
    RecentReadTicket ticket, {
    required bool background,
    required bool full,
  }) async {
    try {
      if (full) {
        // Every page (keyset, API contract §3), never truncated.
        final data = await fetchAllKeysetPages(
          _api,
          '/attendance/me/history',
          limit: historyPageSize,
          background: background,
        );
        if (_disposed || sequence != _historySequence) return;
        history = data.map(AttendanceSummary.fromJson).toList();
        _historyComplete = true;
      } else {
        final page = await fetchFirstKeysetPage(
          _api,
          '/attendance/me/history',
          limit: historyPageSize,
          background: background,
        );
        if (_disposed || sequence != _historySequence) return;
        final fresh = page.rows.map(AttendanceSummary.fromJson).toList();
        history = page.complete ? fresh : mergeHistory(history, fresh);
      }
      historyLoadError = null;
      _recentHistory.loaded(ticket);
    } catch (_) {
      if (_disposed || sequence != _historySequence) return;
      _recentHistory.invalidate();
      historyLoadError = 'Could not check completed shifts. Please try again.';
      // Leave the previous list in place on a transient failure.
    } finally {
      if (!_disposed && sequence == _historySequence) {
        isLoadingHistory = false;
        notifyListeners();
      }
    }
  }

  /// Fresh rows replace the same ids; rows not in [fresh] are kept. Server
  /// order (`clock_in_at DESC, id DESC`).
  @visibleForTesting
  static List<AttendanceSummary> mergeHistory(
    List<AttendanceSummary> previous,
    List<AttendanceSummary> fresh,
  ) {
    final byId = {for (final row in previous) row.id: row};
    for (final row in fresh) {
      byId[row.id] = row;
    }
    return byId.values.toList()..sort((a, b) {
      final byClockIn = b.clockInAt.compareTo(a.clockInAt);
      return byClockIn != 0 ? byClockIn : b.id.compareTo(a.id);
    });
  }

  /// Only ever reflects success after the backend confirms — no optimistic
  /// "clocked in" state before the response lands, so a network failure
  /// never shows a clock-in that didn't actually happen. `qrToken` is
  /// required (the backend rejects a clock-in without one); [location] is
  /// sent when the venue enforces its geofence (or, for an older server that
  /// does not say, as before). A `CHECK_IN_REQUIRED` refusal reloads the
  /// booking's Check In state so the screen offers Check In.
  Future<bool> clockIn(
    String shiftId, {
    required String qrToken,
    LocationFix? location,
  }) async {
    if (isBusy) return false;
    errorMessage = null;
    errorCode = null;
    if (_rejectFix(location)) return false;
    isBusy = true;
    lastQueued = null;
    _forgetRecent();
    notifyListeners();
    final attempt = _offlineAttempt(shiftId);
    try {
      if (await _blockedByUnsent()) return false;
      if (attempt.saveFirst) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.clockIn,
          shiftId,
          qrToken: qrToken,
          location: location,
        );
      }
      final data =
          await _api.post(
                '/attendance/clock-in',
                body: {
                  'shiftId': shiftId,
                  'qrToken': qrToken,
                  ...?location?.toJson(),
                },
                headers: attempt.headers,
              )
              as Map<String, dynamic>;
      active = AttendanceSummary.fromJson(data);
      await refreshActive();
      startGeofenceMonitoring();
      return true;
    } catch (e) {
      if (attempt.queueable && isNoResponseFailure(e)) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.clockIn,
          shiftId,
          qrToken: qrToken,
          location: location,
        );
      }
      _fail(e);
      if (errorCode == 'CHECK_IN_REQUIRED') unawaited(loadCheckIn(shiftId));
      return false;
    } finally {
      isBusy = false;
      notifyListeners();
    }
  }

  /// Clock Out of [clockOutShiftId]. Offline (M4) it is saved on this phone, never applied locally: the open
  /// attendance and its server timer stay as they are until the server confirms.
  Future<bool> clockOut({
    required String qrToken,
    LocationFix? location,
  }) async {
    if (isBusy) return false;
    errorMessage = null;
    errorCode = null;
    if (_rejectFix(location)) return false;
    isBusy = true;
    lastQueued = null;
    _forgetRecent();
    notifyListeners();
    final shiftId = clockOutShiftId;
    final attempt = _offlineAttempt(shiftId);
    try {
      if (await _blockedByUnsent()) return false;
      if (attempt.saveFirst) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.clockOut,
          shiftId!,
          qrToken: qrToken,
          location: location,
        );
      }
      final result = await _api.post(
        '/attendance/clock-out',
        body: {'qrToken': qrToken, ...?location?.toJson()},
        headers: attempt.headers,
      );
      final completed = AttendanceSummary.fromJson(
        result as Map<String, dynamic>,
      );
      _supersedeActiveReads();
      history = [completed, ...history.where((row) => row.id != completed.id)];
      active = null;
      stopGeofenceMonitoring();
      await loadHistory();
      return true;
    } catch (e) {
      if (attempt.queueable && isNoResponseFailure(e)) {
        return await _saveOffline(
          attempt,
          OfflinePunchType.clockOut,
          shiftId!,
          qrToken: qrToken,
          location: location,
        );
      }
      _fail(e);
      return false;
    } finally {
      isBusy = false;
      notifyListeners();
    }
  }

  /// Starts watching device position (fires on ~50m movement, never a
  /// fixed-interval poll) while a shift is live — stopped the moment the
  /// staff member clocks out, either manually or automatically below. Safe
  /// to call repeatedly (e.g. after `refreshActive()` restores an already-
  /// open attendance on app resume): a stream already running is left as-is.
  /// Never for a venue known not to enforce its geofence: no location is
  /// read or sent there.
  void startGeofenceMonitoring() {
    if (_geofenceSub != null || active == null) return;
    if (geofenceEnforced(active!.shiftId) == false) return;
    try {
      _geofenceSub = Geolocator.getPositionStream(
        locationSettings: const LocationSettings(
          accuracy: LocationAccuracy.high,
          distanceFilter: 50,
        ),
      ).listen(_onPositionUpdate, onError: (_) {});
    } catch (_) {
      // No platform location stream available (e.g. no location plugin
      // registered in this environment) — auto clock-out on geofence exit
      // is simply unavailable; the staff member can still always Clock Out
      // manually via QR, so this never blocks the live shift.
    }
  }

  void stopGeofenceMonitoring() {
    _geofenceSub?.cancel();
    _geofenceSub = null;
  }

  Future<void> _onPositionUpdate(Position position) async {
    if (active == null) return;
    try {
      final data =
          await _api.post(
                '/attendance/geofence-exit',
                body: LocationFix.fromPosition(
                  position,
                  trustedNow: trustedNow,
                ).toJson(),
              )
              as Map<String, dynamic>;
      // The server re-verifies the exit independently (never trusts this
      // report alone) — a 409 "still inside" no-op throws and is swallowed
      // below; only a genuine auto clock-out updates state here.
      _supersedeActiveReads();
      active = AttendanceSummary.fromJson(data);
      stopGeofenceMonitoring();
      await loadHistory();
      notifyListeners();
    } catch (_) {
      // Still inside the geofence, or a transient network error — no state
      // change, keep monitoring.
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _forgetRecent();
    if (_offline?.onApplied == _onOfflineApplied) _offline?.onApplied = null;
    stopGeofenceMonitoring();
    super.dispose();
  }
}

/// One tap's offline decision (see `AttendanceProvider._offlineAttempt`). [key] is null when offline mode may not
/// queue: then nothing about the request changes.
class _OfflineAttempt {
  const _OfflineAttempt(this.key, {required this.saveFirst, this.displayAt});
  final String? key;
  final bool saveFirst;
  final DateTime? displayAt;
  bool get queueable => key != null;
  Map<String, String>? get headers =>
      key == null ? null : {'Idempotency-Key': key!};
}

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

import '../api/api_client.dart';
import '../auth/auth_provider.dart';
import '../../features/home/attendance_provider.dart';
import '../../features/notifications/notifications_provider.dart';
import '../../features/offers/offers_provider.dart';
import '../../features/venue_manager/venue_manager_provider.dart';
import 'realtime_envelope.dart';

/// Why a stream went away (R3): it decides the first retry's window.
enum _DropCause {
  /// The request failed before the stream opened, or the watchdog dropped a
  /// silent stream: this phone's own link, not a fleet event.
  network,

  /// R2 item 6: the stream had opened and its read then failed (an instance
  /// crash, an ingress reload, the drain's fallback): a fleet event.
  reset,

  /// The server ended the stream cleanly.
  server,

  /// The server's `: reconnect` came first, on a stream that had held.
  planned,
}

enum RealtimeConnectionStatus {
  connecting,
  connected,
  reconnecting,
  offline,

  /// 204 (`REALTIME_ENABLED=false`, the default) or 404 (no route): never
  /// retried for the life of this service, i.e. until a new session/identity.
  disabled,

  /// Refused (401/403 after one shared refresh) or the identity changed.
  stopped,
}

/// Timings of [RealtimeConnectionService] (tests shorten nothing: they run on
/// fake time).
class RealtimeTimings {
  const RealtimeTimings({
    this.keepalive = const Duration(seconds: 25),
    this.baseBackoff = const Duration(seconds: 1),
    this.maxBackoff = const Duration(seconds: 30),
    this.sustainedConnection = const Duration(seconds: 60),
    this.defaultRetryAfter = const Duration(seconds: 30),
    this.coalesce = const Duration(milliseconds: 500),
    this.firstRetrySpread = const Duration(seconds: 10),
    this.reconcileSpread = const Duration(seconds: 2),
    this.maxRetryAfter = const Duration(minutes: 5),
    this.handoverLeadMin = const Duration(seconds: 60),
    this.handoverLeadMax = const Duration(seconds: 120),
    this.minimumHandoverDelay = const Duration(seconds: 30),
    this.defaultTokenLifetime = const Duration(minutes: 15),
  });

  final Duration keepalive;
  final Duration baseBackoff;
  final Duration maxBackoff;
  final Duration sustainedConnection;
  final Duration defaultRetryAfter;
  final Duration coalesce;

  /// R3: the first retry after a server-side end is uniform over [0, this).
  final Duration firstRetrySpread;

  /// R3: the reconnect reconcile waits a uniform 0–this.
  final Duration reconcileSpread;

  /// Every Retry-After is clamped to [minRetryAfter] … this.
  final Duration maxRetryAfter;

  /// F9 (R2): the make-before-break handover starts a uniform
  /// [handoverLeadMin]–[handoverLeadMax] before the stream token's `exp`.
  final Duration handoverLeadMin;
  final Duration handoverLeadMax;

  /// F9: no handover sooner than this after a stream opened (a token already
  /// this close to `exp`, or a skewed device clock): the server's close at
  /// `exp` and the ordinary reconnect take over.
  final Duration minimumHandoverDelay;

  /// F9: the token lifetime assumed when the token carries no `iat`.
  final Duration defaultTokenLifetime;

  /// A `: reconnect` resets the backoff only on a stream up this long (one
  /// keepalive): a server writing it on every short stream cannot hold the
  /// backoff down.
  Duration get plannedCloseMinimumUptime => keepalive;

  /// No byte (event or `: keepalive` comment) for this long → reconnect.
  Duration get watchdog => keepalive * 2;
}

/// What a set of realtime event types refreshes. Only the providers' existing
/// reads; nothing from an event is ever written into application state.
enum RealtimeRefresh { offers, attendance, history, venueManager, unreadCount }

Set<RealtimeRefresh> realtimeRefreshesFor(
  Set<String> types, {
  required bool staff,
  required bool venueManager,
}) {
  final result = <RealtimeRefresh>{};
  for (final type in types) {
    if (type == 'notification.created') result.add(RealtimeRefresh.unreadCount);
    if (staff) {
      if (type.startsWith('offer.') ||
          type == 'shift.updated' ||
          type == 'shift.cancelled') {
        result.add(RealtimeRefresh.offers);
      }
      if (type == 'attendance.changed') {
        result
          ..add(RealtimeRefresh.attendance)
          ..add(RealtimeRefresh.history);
      }
      if (type == 'payroll.record_changed') result.add(RealtimeRefresh.history);
    }
    if (venueManager &&
        (type.startsWith('offer.') ||
            type.startsWith('shift.') ||
            type.startsWith('shift_request.') ||
            type == 'attendance.changed')) {
      result.add(RealtimeRefresh.venueManager);
    }
  }
  return result;
}

/// The Flutter foreground realtime client (Phase C1b): `GET
/// /rest/v1/realtime/stream` (Server-Sent Events) on the same session and
/// bearer token as every other request (`ApiClient.openStream`), mirroring the
/// iOS `RealtimeClient` and the web `realtime-client.ts`.
///
/// - 204 (`REALTIME_ENABLED=false`) / 404 / a 200 that is not an event stream
///   = disabled: one request, then silence until a new session/identity (this
///   service lives in the identity-keyed `MultiProvider` in `app.dart`).
/// - 401/403: ONE refresh through the shared path (`GET /auth/me`, which runs
///   `ApiClient`'s single-flight refresh-or-expire); refused again → stopped.
/// - 429: waits `Retry-After` (default 30 s) plus up to 20 % jitter.
/// - 503 with `Retry-After` (R1 link down, R3 shutting down): waited like a
///   429, never shorter than the backoff already reached. Every Retry-After
///   is clamped to 1 s … 5 min before the jitter.
/// - Any other failure or a dropped stream: backoff 1 s ×2 up to 30 s at
///   50–100 % jitter, reset only after a connection that stayed up ≥ 60 s.
/// - R3 follow-up: when the SERVER ended things (a clean end of stream, a
///   `: reconnect` comment, any other 5xx), the FIRST retry is full jitter
///   over 0–10 s instead of 0.5–1 s, so phones a deploy dropped together do
///   not return together. R2 item 6: a stream that opened and was then reset
///   gets the same 0–10 s first retry. A request that fails before the stream
///   opens, or a watchdog drop, keeps the 0.5–1 s first retry. A
///   `: reconnect` on a stream up ≥ one keepalive is a planned close, not a
///   failure: the backoff starts over, also when the connection then resets
///   or goes silent instead of ending cleanly. The reconnect reconcile waits
///   0–2 s of jitter.
/// - Watchdog: no byte for 2 × keepalive (50 s) → dropped and reconnected.
/// - F9 (R2 make-before-break, as iOS): the server closes a Bearer stream at
///   the access token's `exp` (unchanged). At a jittered 60–120 s before that
///   `exp` (read from the token, never a constant, so today's and longer
///   lifetimes both work) the client refreshes the token through `ApiClient`'s
///   single-flight refresh ([ApiClient.refreshAccessTokenAhead]), opens a
///   second stream, and closes the first only once the second has sent its
///   first line (`: connected`: its subscription is live). At most two
///   streams of this service are open at once (the per-user cap is 3), and
///   the second is given up if no line arrives within one keepalive. At most
///   one refresh-ahead per half token lifetime. A refused second stream (429
///   cap, 5xx, not an event stream) or a refresh that failed on the network
///   keeps the first as it is (the server still closes it at `exp`). A
///   refused refresh ended the session (signed out); the service stops. A
///   handover reconciles only when the old stream had been silent for at
///   least one keepalive. The refresh is the existing one: it never slides
///   the session's idle window (the server only checks it on refresh).
/// - Foreground only (closed on paused/detached, reopened on resume; the
///   shells run their own resume reconcile). After a reconnect that followed a
///   failure or a drop, [reconcile] refetches what may have been missed.
/// - The stream request is background traffic (`X-Crewflow-Background: 1`).
/// - Events: validated envelope, `targetUserId` must be the signed-in user,
///   deduplicated (last 200 ids), coalesced ~0.5 s, then only the providers'
///   existing refreshes run ([realtimeRefreshesFor]), background-flagged.
/// - While live, the polls it covers (Sent Shifts first page, notifications,
///   staff reconcile) slow to `realtimeFallbackPollInterval`; they revert as
///   soon as it is not live ([isLive] + `notifyListeners`).
/// - The session generation is re-checked before every connect and dispatch;
///   a changed identity stops this service for good.
class RealtimeConnectionService extends ChangeNotifier
    with WidgetsBindingObserver {
  RealtimeConnectionService({
    required ApiClient api,
    required AuthProvider auth,
    OffersProvider? offers,
    AttendanceProvider? attendance,
    VenueManagerProvider? venueManager,
    NotificationsProvider? notifications,
    RealtimeTimings timings = const RealtimeTimings(),
    Random? random,
    DateTime Function()? wallNow,
  }) : _api = api,
       _wallNow = wallNow ?? DateTime.now,
       _auth = auth,
       _offers = offers,
       _attendance = attendance,
       _venueManager = venueManager,
       _notifications = notifications,
       _timings = timings,
       _random = random ?? Random(),
       _generation = auth.sessionGeneration {
    WidgetsBinding.instance.addObserver(this);
    unawaited(_connect());
  }

  static const dedupeWindow = 200;
  static const streamPath = '/realtime/stream';

  final ApiClient _api;
  final AuthProvider _auth;
  final OffersProvider? _offers;
  final AttendanceProvider? _attendance;
  final VenueManagerProvider? _venueManager;
  final NotificationsProvider? _notifications;
  final RealtimeTimings _timings;
  final Random _random;
  final int _generation;

  /// F9: the device's wall clock, only to compare with a token's `exp`
  /// (tests: the binding's fake clock). Every wait is a Timer.
  final DateTime Function() _wallNow;

  RealtimeConnectionStatus _status = RealtimeConnectionStatus.offline;
  RealtimeConnectionStatus get status => _status;
  bool get isLive => _status == RealtimeConnectionStatus.connected;

  /// Consecutive failed / short-lived connections (drives the backoff).
  int get attempt => _attempt;

  /// The last wait before a reconnect (tests and diagnostics).
  Duration? lastDelay;

  StreamSubscription<String>? _subscription;
  Timer? _reconnectTimer;
  Timer? _watchdog;
  Timer? _dispatchTimer;

  /// Fires once the current connection has stayed up long enough to reset
  /// the backoff (a Timer, not a Stopwatch: it follows the app's clock).
  Timer? _sustainedTimer;
  Timer? _reconcileTimer;
  bool _sustained = false;

  /// The server's `: reconnect` arrived on the current stream after it had
  /// been up one keepalive (R3).
  bool _plannedClose = false;
  Timer? _plannedCloseArmed;
  bool _plannedCloseEligible = false;
  int _attempt = 0;
  bool _disposed = false;
  bool _backgrounded = false;
  bool _authRetried = false;
  bool _needsReconcile = false;
  bool _connecting = false;
  final Set<String> _pendingTypes = {};

  /// F9: completed make-before-break handovers (tests and diagnostics).
  int get handovers => _handovers;
  int _handovers = 0;

  /// F9: the claimed expiry of the token the current stream was opened with
  /// (null: unreadable, so no handover is armed).
  AccessTokenExpiry? _streamExpiry;
  Timer? _handoverTimer;

  /// F9: running for half a token lifetime after each refresh-ahead attempt;
  /// a handover due meanwhile waits for it ([_handoverDeferred]).
  Timer? _handoverCooldown;
  bool _handoverDeferred = false;
  bool _handingOver = false;

  /// F9: the second stream of a handover until its first line, and the bound
  /// on waiting for that line.
  StreamSubscription<String>? _incoming;
  Timer? _incomingDeadline;

  /// F9: no byte on the current stream for one keepalive (a handover then
  /// reconciles: events may have been missed).
  Timer? _silenceTimer;
  bool _silent = false;

  final Queue<String> _seenEventIds = Queue<String>();
  final Set<String> _seenEventIdSet = <String>{};

  bool get _ended =>
      _status == RealtimeConnectionStatus.disabled ||
      _status == RealtimeConnectionStatus.stopped;
  bool get _canConnect => !_disposed && !_backgrounded && !_ended;

  void _setStatus(RealtimeConnectionStatus next) {
    if (_disposed || _status == next) return;
    final wasLive = isLive;
    _status = next;
    if (wasLive != isLive) _notifications?.setRealtimeLive(isLive);
    notifyListeners();
  }

  bool _identityChanged() {
    if (_auth.sessionGeneration == _generation) return false;
    _end(RealtimeConnectionStatus.stopped);
    return true;
  }

  Future<void> _connect() async {
    if (!_canConnect || _connecting || _subscription != null) return;
    if (_identityChanged()) return;
    _connecting = true;
    _setStatus(RealtimeConnectionStatus.connecting);
    final http.StreamedResponse response;
    final AccessTokenExpiry? expiry;
    try {
      final token = await _api.getAccessToken();
      if (token == null) {
        // No credential at all: AuthProvider owns re-authentication.
        _connecting = false;
        _end(RealtimeConnectionStatus.stopped);
        return;
      }
      // F9: only a scheduling hint for the handover (see [_scheduleHandover]).
      expiry = AccessTokenExpiry.read(token);
      response = await _api.openStream(streamPath);
    } catch (_) {
      _connecting = false;
      if (_canConnect && !_identityChanged()) _retry(_backoff());
      return;
    }
    _connecting = false;
    if (!_canConnect || _identityChanged()) {
      _drain(response);
      return;
    }
    final retryAfter = parseRetryAfter(response.headers['retry-after']);
    switch (response.statusCode) {
      case 200
          when (response.headers['content-type'] ?? '').contains(
            'text/event-stream',
          ):
        _authRetried = false;
        _consume(response, expiry);
      case 200 || 204 || 404:
        // Disabled (or not an event stream at all): never hammer it.
        _drain(response);
        _end(RealtimeConnectionStatus.disabled);
      case 401 || 403:
        _drain(response);
        await _refreshOnceThenRetry();
      case 429:
        _drain(response);
        final parsed = retryAfter ?? _timings.defaultRetryAfter;
        final wait = _clampRetryAfter(parsed);
        _retry(wait + _scale(wait, _random.nextDouble() * 0.2));
      case 503 when retryAfter != null:
        // R1/R3: the server said how long to wait. Never shorter than the
        // backoff already reached, so a long outage still backs off to 30 s.
        _drain(response);
        final wait = _clampRetryAfter(retryAfter);
        _attempt++;
        final floor = _attempt > 1 ? _backoffStep() : Duration.zero;
        final jittered = wait + _scale(wait, _random.nextDouble() * 0.2);
        _retry(jittered > floor ? jittered : floor);
      default:
        _drain(response);
        _retry(
          response.statusCode >= 500
              ? _afterServerEnd(planned: false)
              : _backoff(),
        );
    }
  }

  /// One refresh through the shared path; a second refusal stops for good.
  Future<void> _refreshOnceThenRetry() async {
    if (_authRetried) {
      _end(RealtimeConnectionStatus.stopped);
      return;
    }
    _authRetried = true;
    try {
      // `ApiClient` refreshes on 401 (single-flight) and, when the refresh is
      // refused, ends the session itself (`onSessionExpired`).
      await _api.get('/auth/me', background: true);
    } catch (_) {
      _end(RealtimeConnectionStatus.stopped);
      return;
    }
    if (_canConnect && !_identityChanged()) unawaited(_connect());
  }

  void _consume(http.StreamedResponse response, AccessTokenExpiry? expiry) {
    _sustained = false;
    _sustainedTimer?.cancel();
    _sustainedTimer = Timer(
      _timings.sustainedConnection,
      () => _sustained = true,
    );
    _armPlannedClose();
    _setStatus(RealtimeConnectionStatus.connected);
    if (_needsReconcile) _scheduleReconcile();
    _armWatchdog();
    final parser = _parser(isCurrent: () => true);
    _subscription = response.stream
        .transform(utf8.decoder)
        .listen(
          (chunk) => _onChunk(parser, chunk),
          // A reset right after `: reconnect` is still the planned close; any
          // other reset of an open stream is a fleet event (R2 item 6).
          onError: (Object _) => _onStreamError(),
          onDone: _onStreamDone,
          cancelOnError: true,
        );
    _streamExpiry = expiry;
    _scheduleHandover();
  }

  /// A new current stream: its own planned-close window (R3).
  void _armPlannedClose() {
    _plannedClose = false;
    _plannedCloseEligible = false;
    _plannedCloseArmed?.cancel();
    _plannedCloseArmed = Timer(
      _timings.plannedCloseMinimumUptime,
      () => _plannedCloseEligible = true,
    );
  }

  /// [isCurrent]: false while a handover's second stream is not yet the
  /// current one (its `: reconnect` must not mark the current stream).
  SseStreamParser _parser({required bool Function() isCurrent}) =>
      SseStreamParser(
        onComment: (comment) {
          if (comment == 'reconnect' && _plannedCloseEligible && isCurrent()) {
            _plannedClose = true;
          }
        },
      );

  void _onChunk(SseStreamParser parser, String chunk) {
    _armWatchdog();
    for (final frame in parser.addChunk(chunk)) {
      _handleFrame(frame);
    }
  }

  void _onStreamError() =>
      _dropped(_plannedClose ? _DropCause.planned : _DropCause.reset);

  void _onStreamDone() =>
      _dropped(_plannedClose ? _DropCause.planned : _DropCause.server);

  void _armWatchdog() {
    _silent = false;
    _silenceTimer?.cancel();
    _silenceTimer = Timer(_timings.keepalive, () => _silent = true);
    _watchdog?.cancel();
    _watchdog = Timer(_timings.watchdog, () {
      unawaited(_subscription?.cancel());
      // A silent stream after `: reconnect` (its FIN lost) is still the planned close.
      _dropped(_plannedClose ? _DropCause.planned : _DropCause.network);
    });
  }

  /// The reconnect reconcile, after 0–[RealtimeTimings.reconcileSpread] of
  /// jitter (R3): N phones a deploy reconnected together do not all refetch
  /// in the same second. A drop before it fires leaves [_needsReconcile] set,
  /// so the next connect reconciles instead.
  void _scheduleReconcile() {
    _reconcileTimer?.cancel();
    _reconcileTimer = Timer(
      _scale(_timings.reconcileSpread, _random.nextDouble()),
      () {
        _reconcileTimer = null;
        if (!isLive || !_needsReconcile) return;
        _needsReconcile = false;
        reconcile();
      },
    );
  }

  void _dropped(_DropCause cause) {
    if (_subscription == null) return;
    _subscription = null;
    _watchdog?.cancel();
    _silenceTimer?.cancel();
    _sustainedTimer?.cancel();
    _plannedCloseArmed?.cancel();
    _reconcileTimer?.cancel();
    // F9: a handover never lands on a stream that already ended.
    _cancelHandover();
    if (!_canConnect) return;
    if (_sustained) _attempt = 0;
    if (_identityChanged()) return;
    _retry(
      cause == _DropCause.network
          ? _backoff()
          : _afterServerEnd(planned: cause == _DropCause.planned),
    );
  }

  // F9 (R2 make-before-break) -----------------------------------------------

  static const _maxTokenLifetime = Duration(hours: 24);

  /// Arms the refresh-ahead for the current stream at a jittered 60–120 s
  /// before its token's `exp`; nothing when the expiry is unreadable or the
  /// moment is sooner than [RealtimeTimings.minimumHandoverDelay].
  void _scheduleHandover() {
    _handoverTimer?.cancel();
    _handoverTimer = null;
    final expiry = _streamExpiry;
    if (expiry == null || _subscription == null || !_canConnect) return;
    if (_handoverCooldown != null) {
      // At most one refresh-ahead per half token lifetime, whatever the
      // device clock says: planned again when the cooldown ends.
      _handoverDeferred = true;
      return;
    }
    final lifetime = _lifetimeOf(expiry);
    final spread = _timings.handoverLeadMax - _timings.handoverLeadMin;
    final lead =
        _timings.handoverLeadMin + _scale(spread, _random.nextDouble());
    var remaining = expiry.expiresAt.difference(_wallNow());
    if (remaining > lifetime) remaining = lifetime;
    final delay = remaining - lead;
    if (delay < _timings.minimumHandoverDelay) return;
    _handoverTimer = Timer(delay, () {
      _handoverTimer = null;
      unawaited(_handOver());
    });
  }

  /// `exp − iat`, the default when the token has no `iat`, and never more
  /// than a day whatever the token claims (a later close is always safe).
  Duration _lifetimeOf(AccessTokenExpiry expiry) {
    final claimed = expiry.lifetime > Duration.zero
        ? expiry.lifetime
        : _timings.defaultTokenLifetime;
    return claimed > _maxTokenLifetime ? _maxTokenLifetime : claimed;
  }

  void _startHandoverCooldown(Duration length) {
    _handoverCooldown?.cancel();
    _handoverDeferred = false;
    _handoverCooldown = Timer(length, () {
      _handoverCooldown = null;
      if (!_handoverDeferred) return;
      _handoverDeferred = false;
      _scheduleHandover();
    });
  }

  bool _stillCurrent(StreamSubscription<String> current) =>
      identical(_subscription, current) && _canConnect && !_identityChanged();

  Future<void> _handOver() async {
    final current = _subscription;
    final expiry = _streamExpiry;
    if (current == null || expiry == null || _handingOver) return;
    if (!_stillCurrent(current)) return;
    _handingOver = true;
    try {
      await _handOverFrom(current, expiry);
    } finally {
      _handingOver = false;
    }
  }

  Future<void> _handOverFrom(
    StreamSubscription<String> current,
    AccessTokenExpiry expiry,
  ) async {
    _startHandoverCooldown(_lifetimeOf(expiry) ~/ 2);
    try {
      await _api.refreshAccessTokenAhead(
        streamTokenExpiresAt: expiry.expiresAt,
      );
    } on ApiException catch (e) {
      if (e.statusCode == 401 || e.statusCode == 403) {
        // The refresh was refused (the session already ended through the
        // usual expiry path) or the identity changed: signed out stays out.
        _end(RealtimeConnectionStatus.stopped);
      }
      // Anything else (5xx, 429, a timeout): keep this stream; the server's
      // close at `exp` and the ordinary reconnect take over.
      return;
    } catch (_) {
      return; // offline: the same
    }
    if (!_stillCurrent(current)) return;
    final http.StreamedResponse next;
    final AccessTokenExpiry? nextExpiry;
    try {
      nextExpiry = AccessTokenExpiry.read(await _api.getAccessToken());
      next = await _api.openStream(streamPath);
    } catch (_) {
      return; // the current stream stays
    }
    if (!_stillCurrent(current)) {
      _discard(next);
      return;
    }
    final eventStream =
        next.statusCode == 200 &&
        (next.headers['content-type'] ?? '').contains('text/event-stream');
    if (!eventStream) {
      _discard(next);
      if (next.statusCode == 401 || next.statusCode == 403) {
        // Refused right after a good refresh: this session may not stream.
        _end(RealtimeConnectionStatus.stopped);
      }
      // 429 (the per-user cap), 204, 404, 5xx: keep the current stream.
      return;
    }
    _listenIncoming(current, next, nextExpiry);
  }

  /// The second stream: it becomes the current one on its first line, and
  /// only then is the old one closed.
  void _listenIncoming(
    StreamSubscription<String> current,
    http.StreamedResponse next,
    AccessTokenExpiry? nextExpiry,
  ) {
    var promoted = false;
    final parser = _parser(isCurrent: () => promoted);
    late final StreamSubscription<String> incoming;
    incoming = next.stream
        .transform(utf8.decoder)
        .listen(
          (chunk) {
            if (!promoted) {
              if (!identical(_incoming, incoming) || !_stillCurrent(current)) {
                _abandonIncoming(incoming);
                return;
              }
              promoted = true;
              _promote(current, incoming, nextExpiry);
            }
            _onChunk(parser, chunk);
          },
          onError: (Object _) =>
              promoted ? _onStreamError() : _abandonIncoming(incoming),
          onDone: () => promoted ? _onStreamDone() : _abandonIncoming(incoming),
          cancelOnError: true,
        );
    _incoming = incoming;
    _incomingDeadline?.cancel();
    // Bounded: no first line within one keepalive → the new stream is given up.
    _incomingDeadline = Timer(_timings.keepalive, () {
      _incomingDeadline = null;
      _abandonIncoming(incoming);
    });
  }

  void _promote(
    StreamSubscription<String> current,
    StreamSubscription<String> incoming,
    AccessTokenExpiry? nextExpiry,
  ) {
    _incoming = null;
    _incomingDeadline?.cancel();
    _incomingDeadline = null;
    // The old stream had gone quiet: events may have been missed meanwhile.
    if (_silent) _needsReconcile = true;
    _subscription = incoming;
    // A cancelled subscription never reports done: no reconnect follows.
    unawaited(current.cancel());
    _handovers++;
    // One connection to the backoff: the sustained timer carries on.
    _armPlannedClose();
    _armWatchdog();
    if (_needsReconcile) _scheduleReconcile();
    _streamExpiry = nextExpiry;
    _scheduleHandover();
  }

  void _abandonIncoming(StreamSubscription<String> incoming) {
    if (!identical(_incoming, incoming)) return;
    _incoming = null;
    _incomingDeadline?.cancel();
    _incomingDeadline = null;
    unawaited(incoming.cancel());
  }

  void _cancelHandover() {
    _handoverTimer?.cancel();
    _handoverTimer = null;
    _handoverDeferred = false;
    _streamExpiry = null;
    final incoming = _incoming;
    if (incoming != null) _abandonIncoming(incoming);
  }

  /// Closes a response nobody will read (an open event stream is never
  /// drained: it would stay open).
  void _discard(http.StreamedResponse response) => unawaited(
    response.stream.listen(null, cancelOnError: true).cancel(),
  );

  /// R3: the server ended things (R2 item 6: or an open stream was reset).
  /// A planned close is not a failure (the backoff starts over); the first
  /// retry is full jitter over 0–10 s; later ones keep the backoff.
  Duration _afterServerEnd({required bool planned}) {
    if (planned) _attempt = 0;
    if (_attempt == 0) {
      _attempt = 1;
      return _scale(_timings.firstRetrySpread, _random.nextDouble());
    }
    return _backoff();
  }

  Duration _backoff() {
    _attempt++;
    return _backoffStep();
  }

  Duration _clampRetryAfter(Duration wait) {
    if (wait < minRetryAfter) return minRetryAfter;
    if (wait > _timings.maxRetryAfter) return _timings.maxRetryAfter;
    return wait;
  }

  /// The jittered step for the current attempt (1 s ×2 up to 30 s).
  Duration _backoffStep() {
    final step =
        _timings.baseBackoff * pow(2, min(max(_attempt - 1, 0), 20)).toInt();
    final base = step > _timings.maxBackoff ? _timings.maxBackoff : step;
    // 50–100 % of the step: phones that lost the server together do not come
    // back together.
    return _scale(base, 0.5 + _random.nextDouble() * 0.5);
  }

  void _retry(Duration delay) {
    _needsReconcile = true;
    lastDelay = delay;
    _setStatus(RealtimeConnectionStatus.reconnecting);
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(delay, () => unawaited(_connect()));
  }

  static Duration _scale(Duration d, double factor) =>
      Duration(microseconds: (d.inMicroseconds * factor).round());

  void _drain(http.StreamedResponse response) =>
      unawaited(response.stream.drain<void>().catchError((Object _) {}));

  void _close() {
    _reconnectTimer?.cancel();
    _watchdog?.cancel();
    _silenceTimer?.cancel();
    _sustainedTimer?.cancel();
    _plannedCloseArmed?.cancel();
    _reconcileTimer?.cancel();
    _dispatchTimer?.cancel();
    _dispatchTimer = null;
    _pendingTypes.clear();
    _cancelHandover();
    final subscription = _subscription;
    _subscription = null;
    unawaited(subscription?.cancel());
  }

  void _end(RealtimeConnectionStatus status) {
    _close();
    _setStatus(status);
  }

  void _handleFrame(SseFrame frame) {
    if (!_canConnect || _identityChanged()) return;
    final envelope = parseRealtimeEnvelope(frame.data);
    if (envelope == null) return; // malformed / unknown: dropped, never crashes
    // The server already addresses the recipient; this is defence in depth.
    final userId = _auth.user?.id;
    if (userId == null ||
        envelope.targetUserId?.toLowerCase() != userId.toLowerCase()) {
      return;
    }
    if (!_rememberEventId(envelope.eventId)) return; // at-least-once duplicate
    _pendingTypes.add(envelope.type);
    _dispatchTimer ??= Timer(_timings.coalesce, _dispatch);
  }

  /// Bounded FIFO dedupe; false for an id already seen.
  bool _rememberEventId(String eventId) {
    final key = eventId.toLowerCase();
    if (!_seenEventIdSet.add(key)) return false;
    _seenEventIds.add(key);
    if (_seenEventIds.length > dedupeWindow) {
      _seenEventIdSet.remove(_seenEventIds.removeFirst());
    }
    return true;
  }

  void _dispatch() {
    _dispatchTimer = null;
    final types = Set<String>.of(_pendingTypes);
    _pendingTypes.clear();
    if (types.isEmpty || _disposed || _identityChanged()) return;
    _run(
      realtimeRefreshesFor(
        types,
        staff: _offers != null || _attendance != null,
        venueManager: _venueManager != null,
      ),
    );
  }

  /// Every refresh is an existing provider read, background-flagged, and
  /// single-flight inside the provider (a burst costs at most one extra run).
  void _run(Set<RealtimeRefresh> refreshes, {bool background = true}) {
    for (final refresh in refreshes) {
      switch (refresh) {
        case RealtimeRefresh.offers:
          unawaited(_offers?.load(silent: true, background: background));
        case RealtimeRefresh.attendance:
          unawaited(
            _attendance?.refreshActive(
              silent: true,
              background: background,
              // F4: an event needs a read sent after it: one trailing read
              // after the one in flight (a burst costs at most two).
              afterInFlight: background,
            ),
          );
        case RealtimeRefresh.history:
          unawaited(
            _attendance?.loadHistory(
              silent: true,
              background: background,
              // F4: an event needs a read sent after it: one trailing read
              // after the one in flight (a burst costs at most two).
              afterInFlight: background,
            ),
          );
        case RealtimeRefresh.venueManager:
          unawaited(
            _venueManager?.refresh(silent: true, background: background),
          );
        case RealtimeRefresh.unreadCount:
          unawaited(_notifications?.refreshUnreadCount(background: background));
      }
    }
  }

  /// Refetches everything this identity shows (after a reconnect that
  /// followed a drop, or a push notification): the stream cannot have
  /// delivered what happened while it was down. [background] is false only
  /// for a notification TAP (real user activity); a reconnect or a push
  /// arrival never slides the session's idle window.
  void reconcile({bool background = true}) {
    if (_disposed || _identityChanged()) return;
    unawaited(
      _offers?.load(silent: true, background: background, joinInFlight: true),
    );
    _run(background: background, {
      if (_attendance != null) ...[
        RealtimeRefresh.attendance,
        RealtimeRefresh.history,
      ],
      if (_venueManager != null) RealtimeRefresh.venueManager,
      RealtimeRefresh.unreadCount,
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.paused:
      case AppLifecycleState.detached:
        _enterBackground();
      case AppLifecycleState.resumed:
        _leaveBackground();
      case AppLifecycleState.inactive:
      case AppLifecycleState.hidden:
        break;
    }
  }

  void _enterBackground() {
    if (_disposed || _backgrounded) return;
    _backgrounded = true;
    _close();
    if (!_ended) _setStatus(RealtimeConnectionStatus.offline);
  }

  void _leaveBackground() {
    if (_disposed || !_backgrounded) return;
    _backgrounded = false;
    // The shells reconcile on resume themselves; the backoff starts over.
    _attempt = 0;
    _needsReconcile = false;
    unawaited(_connect());
  }

  @override
  void dispose() {
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    _close();
    _handoverCooldown?.cancel();
    _handoverCooldown = null;
    super.dispose();
  }
}

import 'dart:async';
import 'dart:io' show HandshakeException, SocketException;

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import '../api/api_client.dart';
import '../polling/single_flight.dart';
import '../push/push_device_store.dart';
import '../services/location_service.dart';
import 'boot_clock.dart';
import 'entry_signer.dart';
import 'integrity_signal.dart' as integrity;
import 'offline_config.dart';
import 'offline_entry.dart';
import 'offline_messages.dart';
import 'offline_queue_store.dart';
import 'offline_sync_client.dart';
import 'offline_ticket.dart';

/// True when a request failed BEFORE any response arrived (DESIGN §3.1): no connectivity, DNS, socket or TLS failure,
/// or this client giving up waiting ([ApiTimeoutException], [TimeoutException]: an uncertain outcome: the same idempotency key is reused, so the server either reports the first
/// attempt as applied or applies it once). Any HTTP response, a 5xx or a server/proxy 408 included, is NOT this: it is shown as an error (security review L2).
bool isNoResponseFailure(Object error) =>
    error is SocketException ||
    error is HandshakeException ||
    error is http.ClientException ||
    error is TimeoutException ||
    error is ApiTimeoutException;

enum OfflineCaptureOutcome {
  queued,
  notEnabled,
  needsTicket,
  full,
  unreadable,
  notClockedIn,
  alreadySaved,
  failed,
}

class OfflineCaptureResult {
  const OfflineCaptureResult(this.outcome, {this.punch, this.message});
  final OfflineCaptureOutcome outcome;
  final QueuedPunch? punch;

  /// Staff text for a refused capture (null when queued).
  final String? message;
  bool get queued => outcome == OfflineCaptureOutcome.queued;
}

/// The offline queue for ONE signed-in staff member (created per session in `app.dart`, keyed by user id, disposed on
/// logout or account switch).
///
/// It only ever holds anything when every switch in `offline_config.dart` is on; today the device-key signer is a
/// placeholder that is never available, so [mayQueue] is always false on a real phone (owner HARD RULE).
class OfflineSyncController extends ChangeNotifier {
  OfflineSyncController({
    required this.userId,
    OfflineQueueStore? store,
    BootClock? bootClock,
    OfflineEntrySigner? signer,
    bool Function()? rootedSignal,
    bool? buildFlag,
    DateTime Function()? deviceNow,
    OfflineSyncClient? client,
  }) : _client = client,
       _store = store ?? OfflineQueueStore(),
       _bootClock = bootClock ?? const PlatformBootClock(),
       _signer = signer ?? const UnavailableEntrySigner(),
       _rootedSignal = rootedSignal ?? integrity.rootedSignal,
       _buildFlag = buildFlag ?? kOfflineAttendanceBuildFlag,
       _deviceNow = deviceNow ?? DateTime.now {
    ready = _restore();
  }

  final String userId;
  final OfflineQueueStore _store;
  final BootClock _bootClock;
  final OfflineEntrySigner _signer;
  final bool Function() _rootedSignal;
  final bool _buildFlag;
  final DateTime Function() _deviceNow;

  /// Null: nothing is ever sent (tests of capture only).
  final OfflineSyncClient? _client;
  final SingleFlight _flight = SingleFlight();
  int _failures = 0;
  DateTime? _backoffUntil;
  DateTime? _retryAfterUntil;

  /// Called after a sync in which the server acknowledged at least one entry, so the attendance state is re-read
  /// from the server (the card switches to the server timer only then).
  VoidCallback? onApplied;

  /// One-off server notices for the staff member (the D3 "recorded as your shift start" line). Display only.
  final List<String> notices = [];

  bool get isSyncing => _flight.isRunning;

  /// Whether this controller can send at all (a client exists and the build has the offline flag). A flag-off build is
  /// inert: it never sends, so it must never hold back an online punch either (re-review M).
  bool get canSend => _client != null && _buildFlag;

  /// The last run stopped because there was genuinely no connection (no response at all), as opposed to a server
  /// answer (5xx, 403, 404, 429, an unanswered entry) or a session mismatch.
  bool _lastSyncNoNetwork = false;
  bool get lastSyncHadNoNetwork => _lastSyncNoNetwork;

  /// Something for the banner to show.
  bool get hasSomethingToShow =>
      _entries.isNotEmpty || unreadable || notices.isNotEmpty;

  /// Completes once the stored queue and ticket have been read.
  late final Future<void> ready;
  bool _disposed = false;

  /// What the last `GET /attendance/me/active` said (`offline.enabled == true` exactly). Off until then.
  bool _serverEnabled = false;
  bool get serverEnabled => _serverEnabled;
  StoredOfflineTicket? _ticket;
  List<QueuedPunch> _entries = const [];

  /// A stored queue exists but cannot be read (nothing in it can be sent; see [OfflineQueueSnapshot.unreadable]).
  bool _unreadable = false;
  bool get unreadable => _unreadable;

  /// The stored queue could not be read at start-up (secure storage failed). Memory may then be EMPTY while punches
  /// are stored, so logout re-reads the store and never clears on this state alone (security review L3).
  bool _restoreFailed = false;

  List<QueuedPunch> get entries => _entries;
  Iterable<QueuedPunch> get pending => _entries.where((e) => e.isPending);
  int get pendingCount => pending.length;

  /// Punches waiting to send (new punches are saved after them, in order).
  bool get hasUnsent => pendingCount > 0;

  /// D18: logout asks first while any entry is one the server never received: waiting, too old to send, or parked
  /// (security review M-1: deleting those silently would lose a punch with no trace). Server-refused results are not
  /// counted; the server has them.
  int get unacknowledgedCount =>
      _entries.where((e) => e.isUnacknowledged).length;

  /// Entries the staff member should look at (refused, too old, could not send) or an unreadable queue.
  bool get needsAttention => unreadable || _entries.any((e) => !e.isPending);

  /// Whether a failed punch may be saved on this phone instead (synchronous pre-check; [capture] re-checks the boot
  /// clock and the ticket age).
  bool get mayQueue =>
      _buildFlag &&
      serverEnabled &&
      _ticket != null &&
      _signer.isAvailable &&
      _signer.deviceKeyId != null &&
      !unreadable;

  /// A fresh UUID v4 for one tap; the online attempt and its queued fallback share it (D17).
  String newIdempotencyKey() => PushDeviceStore.generateUuidV4();

  /// The latest pending entry of [type] for [shiftId], if any.
  QueuedPunch? pendingFor(String? shiftId, OfflinePunchType type) {
    if (shiftId == null) return null;
    return pending
        .where((e) => e.entry.shiftId == shiftId && e.entry.type == type)
        .lastOrNull;
  }

  /// The shift a pending clock-in is waiting for, when its clock-out has not been saved yet.
  String? get pendingClockInShiftId {
    for (final e in pending.toList().reversed) {
      if (e.entry.type == OfflinePunchType.clockIn &&
          pendingFor(e.entry.shiftId, OfflinePunchType.clockOut) == null) {
        return e.entry.shiftId;
      }
    }
    return null;
  }

  Future<void> _restore() async {
    try {
      final snapshot = await _store.load(userId);
      _entries = snapshot.entries;
      _unreadable = snapshot.unreadable;
      _restoreFailed = false;
      _ticket = _buildFlag ? await _store.loadTicket(userId) : null;
      await markTooOld();
    } catch (_) {
      // Secure storage unavailable: nothing is queued (mayQueue needs a ticket), nothing is lost, and logout re-reads
      // the store before it clears anything.
      _restoreFailed = true;
    }
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  /// Reads the offline settings and ticket from a successful `GET /attendance/me/active` (DESIGN §3.1, §4.2).
  /// [fetchDuration] is how long that request took: a ticket fetched in more than 10 s is thrown away (the previous
  /// one, if any, is kept). When the build flag or the server says off, any stored ticket is deleted.
  Future<void> ingestActive(
    Map<String, dynamic> data, {
    required Duration fetchDuration,
  }) async {
    // A build without the offline flag does nothing here at all: no platform call, no storage write.
    if (!_buildFlag) {
      _serverEnabled = false;
      // A flag-off build never sends anything, not even entries a flag-on build left behind (security review L6):
      // they stay visible, and the logout guard still offers the explicit discard.
      return;
    }
    final reading = await _bootClock.read();
    await ready;
    final offline = data['offline'];
    _serverEnabled = _buildFlag && offline is Map && offline['enabled'] == true;
    try {
      if (!serverEnabled) {
        if (_ticket != null) {
          _ticket = null;
          await _store.deleteTicket(userId);
        }
      } else {
        await _saveTicket(data['offlineTicket'], reading, fetchDuration);
      }
      await markTooOld();
    } catch (_) {
      // A storage failure leaves the in-memory state as it was; capture re-checks everything.
    }
    _notify();
    // DESIGN §3.5: a successful read (the 30 s reconcile, app resume, any read after a failure) triggers a sync.
    if (_entries.any((e) => e.isPending)) unawaited(syncNow());
  }

  /// Stores a fresh ticket (from `/me/active` or a sync response) with the boot reading taken when it arrived.
  /// Ignored unless offline is on, the token looks sane, the boot clock answered, and the fetch took <= 10 s.
  Future<void> _saveTicket(
    Object? token,
    BootReading? reading,
    Duration fetchDuration,
  ) async {
    if (!_buildFlag || !serverEnabled) return;
    if (token is! String || token.isEmpty || token.length > 4096) return;
    if (reading == null || fetchDuration > OfflineLimits.maxTicketFetch) {
      return;
    }
    final ticket = StoredOfflineTicket(
      token: token,
      bootId: reading.bootId,
      ticketBootMs: reading.elapsedMs,
      deviceWallClockAt: deviceWallClockIso(_deviceNow()),
    );
    await _store.saveTicket(userId, ticket);
    _ticket = ticket;
  }

  /// Saves a punch that could not reach the server. Refused (nothing stored) unless every switch is on, the ticket is
  /// from this boot and under 16 h old, the queue has room, and the device key signs it. The local dependency checks
  /// are UX only (§3.4); the server decides.
  ///
  /// [activeShiftId] is the server's open attendance (if any); [displayAt] is the server-anchored estimate at the tap
  /// (display only; never sent); [location] is the fix taken for this punch, if the venue needs one.
  Future<OfflineCaptureResult> capture({
    required OfflinePunchType type,
    required String shiftId,
    required String idempotencyKey,
    String? activeShiftId,
    String? qrToken,
    LocationFix? location,
    DateTime? displayAt,
  }) async {
    await ready;
    if (unreadable) {
      return const OfflineCaptureResult(
        OfflineCaptureOutcome.unreadable,
        message: OfflineMessages.unreadable,
      );
    }
    if (!mayQueue) {
      return const OfflineCaptureResult(OfflineCaptureOutcome.notEnabled);
    }
    if (pending.any((e) => e.idempotencyKey == idempotencyKey) ||
        pendingFor(shiftId, type) != null) {
      return const OfflineCaptureResult(
        OfflineCaptureOutcome.alreadySaved,
        message: OfflineMessages.alreadySaved,
      );
    }
    if (type == OfflinePunchType.clockOut &&
        activeShiftId != shiftId &&
        pendingFor(shiftId, OfflinePunchType.clockIn) == null) {
      return const OfflineCaptureResult(
        OfflineCaptureOutcome.notClockedIn,
        message: OfflineMessages.notClockedIn,
      );
    }
    final reading = await _bootClock.read();
    final ticket = _ticket;
    if (ticket == null || reading == null || !ticket.canCaptureAt(reading)) {
      return const OfflineCaptureResult(
        OfflineCaptureOutcome.needsTicket,
        message: OfflineMessages.needsTicket,
      );
    }
    try {
      final seq = await _store.nextClientSeq();
      final fixBootMs = location == null
          ? null
          : (reading.elapsedMs - location.age.inMilliseconds).clamp(
              0,
              reading.elapsedMs,
            );
      final unsigned = OfflineEntry(
        idempotencyKey: idempotencyKey,
        clientSeq: seq,
        type: type,
        shiftId: shiftId,
        ticket: ticket.token,
        bootId: ticket.bootId,
        ticketBootMs: ticket.ticketBootMs,
        punchBootId: reading.bootId,
        punchBootMs: reading.elapsedMs,
        deviceWallClockAt: deviceWallClockIso(_deviceNow()),
        integrity: OfflineIntegrity(rootedSignal: _rootedSignal()),
        qrToken: qrToken,
        location: location == null
            ? null
            : OfflineLocation(
                lat: location.lat,
                lng: location.lng,
                accuracyM: location.accuracyM,
                fixBootMs: fixBootMs!,
                mock: location.mock,
              ),
        appVersion: kOfflineAppVersion,
        deviceKeyId: _signer.deviceKeyId,
      );
      final sig = await _signer.sign(unsigned.signingPayload());
      if (sig == null || sig.isEmpty) {
        return const OfflineCaptureResult(
          OfflineCaptureOutcome.failed,
          message: OfflineMessages.captureFailed,
        );
      }
      final punch = QueuedPunch(
        entry: unsigned.withSignature(sig),
        displayAt: displayAt ?? _deviceNow(),
      );
      _entries = await _store.append(userId, punch);
      _notify();
      return OfflineCaptureResult(OfflineCaptureOutcome.queued, punch: punch);
    } on OfflineQueueFullException catch (e) {
      final unreadableQueue = e.reason == 'unreadable';
      return OfflineCaptureResult(
        unreadableQueue
            ? OfflineCaptureOutcome.unreadable
            : OfflineCaptureOutcome.full,
        message: unreadableQueue
            ? OfflineMessages.unreadable
            : OfflineMessages.queueFull,
      );
    } catch (_) {
      return const OfflineCaptureResult(
        OfflineCaptureOutcome.failed,
        message: OfflineMessages.captureFailed,
      );
    }
  }

  /// Marks pending entries older than 72 h (D5) as too old: they are never sent.
  Future<void> markTooOld() async {
    if (!_entries.any((e) => e.isPending)) return;
    final reading = await _bootClock.read();
    final now = _deviceNow();
    bool old(QueuedPunch e) =>
        e.isPending && e.entry.ageAt(reading, now) > OfflineLimits.maxSyncDelay;
    if (!_entries.any(old)) return;
    _entries = await _store.update(
      userId,
      (all) => [
        for (final e in all) old(e) ? e.withState(QueuedPunchState.tooOld) : e,
      ],
    );
  }

  /// Removes one refused / too-old / parked entry after the staff member has seen it. Pending entries cannot be
  /// dismissed one by one (only [discardAll], which the logout guard asks for explicitly).
  Future<void> dismiss(String idempotencyKey) async {
    _entries = await _store.update(
      userId,
      (all) => all
          .where((e) => e.isPending || e.idempotencyKey != idempotencyKey)
          .toList(),
    );
    _notify();
  }

  /// D18: the staff member explicitly discards everything saved on this phone. Discarded = never sent; the manager is
  /// not told. Also clears an unreadable queue and the ticket.
  Future<void> discardAll() async {
    await _store.clear(userId);
    _entries = const [];
    _unreadable = false;
    _restoreFailed = false;
    _ticket = null;
    _notify();
  }

  /// Logout once nothing unacknowledged is left: deletes what is left (server-refused results, the ticket), so nothing
  /// of this session stays at rest. Returns false (and deletes nothing) while any punch is waiting, too old or parked.
  ///
  /// The decision is made on the STORED queue, re-read under the store's lock, never on memory alone: memory can be empty
  /// because start-up could not read the store. An unreadable queue or a store that cannot be read is never cleared
  /// here (only by the explicit discard), and memory is refreshed so the guard shows what is really there (security
  /// review L3).
  Future<bool> clearForLogout() async {
    await ready;
    if (unacknowledgedCount > 0) return false;
    final OfflineQueueSnapshot? left;
    try {
      left = await _store.clearIfNothingUnsent(userId);
    } catch (_) {
      _restoreFailed = true;
      _notify();
      return false;
    }
    if (left != null) {
      _entries = left.entries;
      _unreadable = left.unreadable;
      _restoreFailed = false;
      _notify();
      return false;
    }
    _entries = const [];
    _unreadable = false;
    _restoreFailed = false;
    _ticket = null;
    _notify();
    return true;
  }

  /// Sends pending entries to `POST /attendance/me/sync` (DESIGN §3.5): `clientSeq` order, at most 25 per request,
  /// one request at a time (single-flight; a call during a run shares it).
  ///
  /// - Never from a build without the offline flag (it stays fully inert, even with leftovers), and never while the
  ///   signed-in session belongs to a different user than this queue (checked before every request: the account-switch
  ///   window, security review L6).
  /// - 200: per item, `applied` / `duplicate` / `replayed` entries are deleted, `rejected` ones are kept (with their
  ///   code) until dismissed. The run STOPS at the first entry the response leaves unanswered, so nothing after it can
  ///   overtake it (security review L5); it is retried on the next run.
  /// - 400 / 413 for a whole batch (a client bug): resent one at a time, in order; an entry refused alone is parked
  ///   ("Could not send. Contact support") and never resent.
  /// - 401: the shared [ApiClient] already refreshed the token and retried once; a second 401 means the session
  ///   ended, so this stops (entries stay, keyed to this user).
  /// - 429: waits for `Retry-After` (60 s when absent, at most 15 min), even for "Send now".
  /// - anything else (5xx, 403, 404, network, timeout, a malformed body): exponential backoff from 1 s to 5 min.
  ///   A 503 that says `Retry-After` (H240, owner H245) waits at least that long, still capped at the same 5 min. Each
  ///   automatic wait is still capped at 5 min, but a wait can reach that cap from the first failure, so an untrusted
  ///   clock-in (applied at sync arrival, D4) may land up to 5 min later than under the plain backoff; Send now avoids it.
  ///   [userInitiated] ("Send now") skips this backoff, the 503 floor included, never the 429 wait.
  Future<void> syncNow({bool userInitiated = false}) =>
      _flight.join(() => _drain(userInitiated));

  Future<void> _drain(bool userInitiated) async {
    final client = _client;
    // Saved punches are still sent after the server switched offline off (security review M-2, kept on purpose): holding
    // them would block every online punch behind them (an online punch never overtakes a saved one). A refusal
    // (OFFLINE_NOT_ENABLED) is kept on the phone as a visible refused result with its code until dismissed.
    if (client == null || !_buildFlag) return;
    await ready;
    if (_disposed || _unreadable) return;
    final now = _deviceNow();
    if (_retryAfterUntil != null && now.isBefore(_retryAfterUntil!)) return;
    if (!userInitiated &&
        _backoffUntil != null &&
        now.isBefore(_backoffUntil!)) {
      return;
    }
    try {
      await markTooOld();
    } catch (_) {
      return;
    }
    _lastSyncNoNetwork = false;
    _notify(); // isSyncing
    var acknowledged = false;
    try {
      var finished = true;
      while (!_disposed) {
        final batch = pending.take(OfflineLimits.maxBatch).toList();
        if (batch.isEmpty) break;
        if (!await _sessionIsThisUser(client) ||
            !await _send(client, batch, () => acknowledged = true)) {
          finished = false;
          break;
        }
      }
      // A run that stopped early (an entry left unanswered, or another user's session) backs off like a failure
      // (security review L-2): never an immediate resend on every reconcile.
      if (finished) {
        _failures = 0;
        _backoffUntil = null;
      } else {
        _backOff();
      }
    } on _StopSync {
      // The wait (backoff or Retry-After) is already set; entries stay as they are.
    }
    _notify();
    if (acknowledged && !_disposed) onApplied?.call();
  }

  Future<bool> _sessionIsThisUser(OfflineSyncClient client) async {
    try {
      return await client.sessionUserId() == userId;
    } catch (_) {
      return false;
    }
  }

  /// Sends one batch. True when EVERY entry of it got a final answer (applied / duplicate / replayed / rejected, or
  /// parked); false when at least one is still pending, which stops the run.
  Future<bool> _send(
    OfflineSyncClient client,
    List<QueuedPunch> batch,
    void Function() onAcknowledged,
  ) async {
    try {
      final fetch = Stopwatch()..start();
      final response = await client.postBatch([for (final p in batch) p.entry]);
      fetch.stop();
      final reading = await _bootClock.read();
      await _saveTicket(response.offlineTicket, reading, fetch.elapsed);
      return await _applyResults(batch, response, onAcknowledged);
    } on ApiException catch (e) {
      if (e.statusCode == 400 || e.statusCode == 413) {
        if (batch.length == 1) {
          await _setState(batch.single, QueuedPunchState.parked);
          return true;
        }
        for (final punch in batch) {
          if (_disposed) return false;
          if (!await _send(client, [punch], onAcknowledged)) return false;
        }
        return true;
      }
      if (e.statusCode == 429) {
        final wait = e.retryAfter ?? const Duration(seconds: 60);
        _retryAfterUntil = _deviceNow().add(
          wait > OfflineLimits.maxRetryAfter
              ? OfflineLimits.maxRetryAfter
              : wait,
        );
        throw const _StopSync();
      }
      if (e.statusCode == 401) throw const _StopSync();
      _backOff(floor: e.statusCode == 503 ? e.retryAfter : null);
      throw const _StopSync();
    } on _StopSync {
      rethrow;
    } catch (e) {
      // Network, timeout, malformed body, storage: keep everything, try later.
      _lastSyncNoNetwork = isNoResponseFailure(e);
      _backOff();
      throw const _StopSync();
    }
  }

  /// [floor]: a 503's own `Retry-After` (already parsed by the shared [ApiClient], #576). The wait is then the longer of
  /// the exponential step and the floor, never more than [OfflineLimits.maxBackoff] (H240: the 5xx cap, not the 429
  /// one). It lives in [_backoffUntil], so "Send now" skips it exactly as it skips any 5xx backoff.
  void _backOff({Duration? floor}) {
    _failures++;
    final exponent = (_failures - 1).clamp(0, 16);
    var wait = OfflineLimits.minBackoff * (1 << exponent);
    if (floor != null && floor > wait) wait = floor;
    _backoffUntil = _deviceNow().add(
      wait > OfflineLimits.maxBackoff ? OfflineLimits.maxBackoff : wait,
    );
  }

  /// The current wait before an automatic retry (tests and diagnostics).
  DateTime? get nextAutomaticAttemptAt => _backoffUntil;
  DateTime? get retryAfterUntil => _retryAfterUntil;

  Future<void> _setState(QueuedPunch punch, QueuedPunchState state) async {
    _entries = await _store.update(
      userId,
      (all) => [
        for (final e in all)
          e.idempotencyKey == punch.idempotencyKey ? e.withState(state) : e,
      ],
    );
  }

  /// Applies a 200's per-item outcomes. True when every entry of [batch] got a final answer.
  Future<bool> _applyResults(
    List<QueuedPunch> batch,
    SyncBatchResponse response,
    void Function() onAcknowledged,
  ) async {
    final sent = {for (final p in batch) p.idempotencyKey};
    final byKey = {
      for (final r in response.results)
        if (sent.contains(r.idempotencyKey)) r.idempotencyKey: r,
    };
    var complete = true;
    final newNotices = <String>[];
    _entries = await _store.update(userId, (all) {
      final next = <QueuedPunch>[];
      for (final e in all) {
        final inBatch = e.isPending && sent.contains(e.idempotencyKey);
        final result = inBatch ? byKey[e.idempotencyKey] : null;
        if (!inBatch) {
          next.add(e);
        } else if (result != null && result.acknowledged) {
          onAcknowledged();
          final at = result.appliedAt;
          if (result.flags.contains('clamped_to_schedule') && at != null) {
            newNotices.add(OfflineMessages.clamped(e.entry.type, at));
          }
        } else if (result != null && result.rejected) {
          next.add(
            e.withState(
              QueuedPunchState.rejected,
              code: result.code,
              qrReason: result.reason,
            ),
          );
        } else {
          // Unanswered, or an outcome this build does not know: keep it pending and stop the run here.
          complete = false;
          next.add(e);
        }
      }
      return next;
    });
    notices.addAll(newNotices);
    return complete;
  }

  void dismissNotice(String notice) {
    notices.remove(notice);
    _notify();
  }

  /// Logout must ask: something unsent, an unreadable queue, or a store that could not be read.
  bool get storeUnreadable => _unreadable || _restoreFailed;

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

/// Ends one sync run (the wait is already recorded).
class _StopSync implements Exception {
  const _StopSync();
}

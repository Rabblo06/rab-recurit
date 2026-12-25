import '../api/api_client.dart';

/// Owner M2 (audit D2, 2026-12-19): "Reuse a just-loaded list for 10 s; never
/// reuse the user's own action results."
///
/// Remembers when one list was last read successfully, so a caller that only
/// needs a recent copy (a screen opening again, a tab switch) can show what is
/// already in memory instead of sending the same GET again. It holds no rows
/// itself: the list stays where it already was, in a provider that lives only
/// in memory (owner M10, no disk cache) and is disposed with the signed-in
/// subtree on sign-out or a user switch.
///
/// A copy counts as just loaded ([isFresh]) only while ALL of these hold:
/// - the read that produced it STARTED less than [window] ago, on a monotonic
///   clock AND on the wall clock: a changed device clock can never stretch it,
///   and time the phone spent asleep (which a monotonic clock may not count)
///   still ends it;
/// - no write (POST/PATCH/PUT) went through the session's client since that
///   read started, and none is in flight now ([ApiClient.writeGeneration]), so
///   the person's own action (accept, decline, check-in, clock-in/out, submit,
///   mark read, ...) is never answered from a copy read before or during it;
/// - the session is the same ([ApiClient.sessionGeneration]: sign-out, user or
///   organisation switch);
/// - nothing called [invalidate] since that read started: a realtime event
///   naming the list, a failed read, or any read that must be fresh
///   (pull-to-refresh, after an action, resume, a timer).
///
/// Only callers that ask for it reuse ([isFresh]); every other read is sent as
/// before.
class RecentRead {
  /// [clock] (monotonic) and [wallClock]: injectable for tests only.
  RecentRead(
    this._api, {
    Duration Function()? clock,
    DateTime Function()? wallClock,
  }) : _clock = clock ?? _monotonicNow,
       _wallClock = wallClock ?? DateTime.now;

  /// Owner M2: 10 s.
  static const window = Duration(seconds: 10);

  final ApiClient _api;
  final Duration Function() _clock;
  final DateTime Function() _wallClock;
  int _epoch = 0;
  int _sequence = 0;
  RecentReadTicket? _stamp;

  /// Taken right before a read is sent.
  RecentReadTicket begin() => RecentReadTicket._(
    at: _clock(),
    wallAt: _wallClock(),
    session: _api.sessionGeneration,
    writes: _api.writeGeneration,
    epoch: _epoch,
    sequence: ++_sequence,
  );

  /// The read [ticket] began was applied. Returns false (and stamps nothing)
  /// when it was invalidated meanwhile or a newer read was already stamped.
  /// In the second case the caller may just have applied rows OLDER than the
  /// stamped ones, so the reuse stops altogether.
  bool loaded(RecentReadTicket ticket) {
    if (ticket.epoch != _epoch) return false;
    final stamp = _stamp;
    if (stamp != null && stamp.sequence > ticket.sequence) {
      invalidate();
      return false;
    }
    _stamp = ticket;
    return true;
  }

  /// The copy in memory may no longer be reused, and no read already in
  /// flight will make it reusable again.
  void invalidate() {
    _epoch++;
    _stamp = null;
  }

  /// Whether the copy in memory was just loaded (see the class comment).
  bool get isFresh {
    final stamp = _stamp;
    if (stamp == null) return false;
    final age = _clock() - stamp.at;
    final wallAge = _wallClock().difference(stamp.wallAt);
    final writes = _api.writeGeneration;
    final fresh =
        stamp.epoch == _epoch &&
        stamp.session == _api.sessionGeneration &&
        stamp.writes == writes &&
        writes.isEven && // no write in flight
        !age.isNegative &&
        age < window &&
        !wallAge.isNegative &&
        wallAge < window;
    if (!fresh) _stamp = null;
    return fresh;
  }
}

/// When and under which session/writes one read started (see [RecentRead]).
class RecentReadTicket {
  const RecentReadTicket._({
    required this.at,
    required this.wallAt,
    required this.session,
    required this.writes,
    required this.epoch,
    required this.sequence,
  });
  final Duration at;
  final DateTime wallAt;
  final int session;
  final int writes;
  final int epoch;
  final int sequence;
}

final Stopwatch _monotonic = Stopwatch()..start();
Duration _monotonicNow() => _monotonic.elapsed;

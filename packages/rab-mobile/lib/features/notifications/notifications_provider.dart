import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../core/api/api_client.dart';
import '../../core/models/notification_item.dart';
import '../../core/polling/poll_scheduler.dart';
import '../../core/polling/recent_read.dart';

/// In-app only — polling, no push (mirrors the web console's
/// `NotificationBell.tsx` scope decision this session). Polls unread-count
/// so the badge stays current while the user is on any screen: every
/// [pollInterval] ±20 % (Phase C1), only while the app is in the foreground
/// (one immediate refresh on resume after real backgrounding), all as background traffic
/// (`X-Crewflow-Background`), with 429/backoff from [PollScheduler].
class NotificationsProvider extends ChangeNotifier {
  /// [clock]: the monotonic clock of the M2 reuse window (tests only).
  NotificationsProvider(this._api, {Duration Function()? clock})
    : _recent = RecentRead(_api, clock: clock) {
    unawaited(_refreshUnreadCount().catchError((Object _) {}));
    _poll = PollScheduler(
      interval: pollInterval,
      identity: () => _api.sessionGeneration,
      task: (trigger) => _refreshUnreadCount(background: trigger.isBackground),
    )..start();
  }

  static const pollInterval = Duration(seconds: 60);

  final ApiClient _api;
  late final PollScheduler _poll;

  /// Owner M2: when the inbox list was just loaded (memory only).
  final RecentRead _recent;

  /// Only the most recently started list read is applied: an older one
  /// finishing last (a push arrival's read overtaken by the one after mark
  /// read) never puts the older list back.
  int _loadSequence = 0;
  bool _disposed = false;

  List<NotificationItem> notifications = [];
  bool isLoading = true;
  int unreadCount = 0;

  /// [background]: a push ARRIVAL (`X-Crewflow-Background`); a tap or the
  /// inbox screen is the user's own request.
  ///
  /// [reuseRecent] (owner M2: the inbox opening again): a list loaded less
  /// than 10 s ago, with nothing written, no new notification and no other
  /// read since, is shown without a request (see [RecentRead]). Every other
  /// load (a push, after marking read) reads as before and stops that reuse.
  Future<void> load({bool background = false, bool reuseRecent = false}) async {
    if (reuseRecent) {
      if (_recent.isFresh) return;
    } else {
      _recent.invalidate();
    }
    final ticket = _recent.begin();
    final sequence = ++_loadSequence;
    isLoading = true;
    notifyListeners();
    try {
      final data =
          await _api.get('/notifications', background: background)
              as List<dynamic>;
      if (sequence != _loadSequence) return;
      notifications = data
          .map((e) => NotificationItem.fromJson(e as Map<String, dynamic>))
          .toList();
      unreadCount = notifications.where((n) => n.isUnread).length;
      _recent.loaded(ticket);
    } catch (_) {
      // Overtaken by a newer read: that one decides (and reports) the outcome.
      if (sequence != _loadSequence) return;
      _recent.invalidate();
      rethrow;
    } finally {
      if (sequence == _loadSequence) {
        isLoading = false;
        notifyListeners();
      }
    }
  }

  /// Best-effort for the UI (a failed poll keeps the last count); the error
  /// still reaches the scheduler so it can back off.
  Future<void> _refreshUnreadCount({bool background = false}) async {
    final data =
        await _api.get('/notifications/unread-count', background: background)
            as Map<String, dynamic>;
    if (_disposed) return;
    final count = data['count'] as int;
    // M2: the inbox changed since the list was read; do not reuse it.
    if (count != unreadCount) _recent.invalidate();
    unreadCount = count;
    notifyListeners();
  }

  /// Realtime `notification.created` (background traffic). Never throws.
  /// The event names the inbox: a list read before it is never reused (M2).
  Future<void> refreshUnreadCount({bool background = false}) {
    _recent.invalidate();
    return _refreshUnreadCount(
      background: background,
    ).catchError((Object _) {});
  }

  /// While the realtime stream is live the badge poll is only a safety net.
  void setRealtimeLive(bool live) =>
      _poll.setInterval(live ? realtimeFallbackPollInterval : pollInterval);

  /// The badge's own cadence right now ([pollInterval], or
  /// [realtimeFallbackPollInterval] while the realtime stream is live).
  Duration get badgeInterval => _poll.interval;

  /// Step 9, one timer per screen: a screen that already polls (the staff
  /// `AppShell` reconcile) reads the badge on its own timer through
  /// [pollUnreadCount] and parks this provider's timer meanwhile. Releasing it
  /// resumes this timer with one read, deferred to a microtask so a release
  /// that is part of tearing the whole signed-in subtree down (logout, account
  /// switch) never sends a request: by then this provider is disposed too.
  ///
  /// Counted, not a flag: a new owner can mount before the old one is disposed
  /// (Flutter runs the new State's initState first), and the timer resumes only
  /// when the last owner has left.
  void setBadgeReadByScreen(bool readByScreen) {
    if (_disposed) return;
    if (readByScreen) {
      _badgeOwners++;
      _poll.setVisible(false);
    } else {
      if (_badgeOwners > 0) _badgeOwners--;
      if (_badgeOwners > 0) return;
      scheduleMicrotask(() {
        if (!_disposed && _badgeOwners == 0) _poll.setVisible(true);
      });
    }
  }

  int _badgeOwners = 0;

  /// One unread-count read for a screen's own poll. Throws on failure (the
  /// last count stays on screen) so that poll can back off or honour
  /// `Retry-After`.
  Future<void> pollUnreadCount({bool background = false}) =>
      _refreshUnreadCount(background: background);

  Future<void> markRead(String id) async {
    try {
      await _api.post('/notifications/$id/read');
      await load();
    } catch (_) {
      // Best-effort.
    }
  }

  Future<void> markAllRead() async {
    try {
      await _api.post('/notifications/read-all');
      await load();
    } catch (_) {
      // Best-effort.
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _poll.dispose();
    super.dispose();
  }
}

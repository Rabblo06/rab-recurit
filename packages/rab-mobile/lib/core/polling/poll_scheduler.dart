import 'dart:async';
import 'dart:math';

import 'package:flutter/widgets.dart';

import '../api/api_client.dart';
import 'resume_gate.dart';
import 'single_flight.dart';

/// Why a poll task is running. [timer] and [resume] are automatic traffic and send `X-Crewflow-Background: 1` (see
/// [PollTriggerX.isBackground]): a refresh on returning from the background is not the person's own action (owner I1,
/// H18 a; [resumeRefreshIsBackground] is the one switch), exactly like iOS #457. Coming back to a screen or tab
/// ([visible]) and [manual] refreshes are the person's own activity and stay unmarked (H18 b).
enum PollTrigger { timer, resume, visible, manual }

/// While the realtime stream is live (Phase C1b), the polls it covers (Sent
/// Shifts first page, notifications, staff reconcile) fall back to this
/// slower safety-net interval; they revert to their own when it drops.
const realtimeFallbackPollInterval = Duration(seconds: 120);

extension PollTriggerX on PollTrigger {
  bool get isBackground =>
      this == PollTrigger.timer ||
      (this == PollTrigger.resume && resumeRefreshIsBackground);
}

/// The Phase C1 client polling policy, once, for every Flutter timer:
///
/// - the interval gets ±[jitter] (default 20 %) so phones sharing one venue Wi-Fi do not poll in lockstep;
/// - at most one run in flight ([SingleFlight]); the next delay starts after a run ends, so runs never overlap;
/// - runs only while the app is in the foreground (`AppLifecycleState`) AND the owner says the screen is visible
///   ([visible]); a hidden screen or a backgrounded app has no timer at all;
/// - one immediate run on returning to the foreground ([refreshOnResume]; only after a real hidden/paused, never after
///   `inactive` alone, see [ResumeGate]) or on becoming visible again;
/// - HTTP 429: waits the server's `Retry-After` (default [defaultRetryAfter]) plus up to +[jitter], never less;
/// - any other failure: exponential backoff (×2 per consecutive failure, capped at [maxBackoff]), jittered, reset
///   by the first success;
/// - HTTP 503 with a readable `Retry-After` (rate-limit store down, realtime shutting down, auth unavailable): the same
///   backoff, but never earlier than the server asked (owner Q3). The server's value is capped at [maxBackoff], so a
///   bad or hostile header cannot park polling, and a short one never makes polling faster than the backoff;
/// - inside a 429/503 `Retry-After` window (capped at [maxBackoff], plus 0 to +[jitter]), becoming visible or
///   returning to the foreground does not run at once: the catch-up run waits for the window to close. [refreshNow]
///   (the person's own pull to refresh) still runs now;
/// - [identity] (e.g. `ApiClient.sessionGeneration`): when it changes (logout / account switch) the scheduler stops
///   for good and never runs the task again under the new identity.
///
/// The task throws on failure; it is responsible for keeping its last good data on screen.
class PollScheduler with WidgetsBindingObserver {
  PollScheduler({
    required Duration interval,
    required Future<void> Function(PollTrigger trigger) task,
    this.jitter = 0.2,
    this.maxBackoff = const Duration(minutes: 5),
    this.defaultRetryAfter = const Duration(seconds: 30),
    this.refreshOnResume = true,
    this.identity,
    this.onError,
    this.onSuccess,
    Random? random,
    bool visible = true,
  }) : _interval = interval,
       _task = task,
       _random = random ?? Random(),
       _visible = visible;

  Duration _interval;
  Duration get interval => _interval;
  final double jitter;
  final Duration maxBackoff;
  final Duration defaultRetryAfter;

  /// False when the owner already does its own (larger) refresh on resume, so this scheduler only re-arms its timer.
  final bool refreshOnResume;
  final Object? Function()? identity;
  final void Function(Object error)? onError;
  final VoidCallback? onSuccess;

  final Future<void> Function(PollTrigger trigger) _task;
  final Random _random;
  final SingleFlight _flight = SingleFlight();
  Timer? _timer;
  bool _started = false;
  bool _stopped = false;
  bool _visible;
  bool _foreground = true;
  Object? _identity;
  int _failures = 0;
  Duration? _retryAfter;

  /// The server's `Retry-After` from the last 503 (capped at [maxBackoff]): a floor under the ordinary backoff.
  Duration? _serverWait;

  /// Open from the last failure for its `Retry-After` (429, or 503 with a readable header), capped at [maxBackoff],
  /// plus 0 to +[jitter] of that (never shorter than the server asked). A visible/resume trigger inside it waits for it
  /// to close instead of running.
  Timer? _window;

  /// The visible/resume trigger that arrived inside [_window]: it runs when the window closes (if still active).
  PollTrigger? _deferred;

  /// Consecutive failures since the last success (0 = healthy).
  int get failures => _failures;
  bool get isScheduled => _timer?.isActive ?? false;
  bool get isRunning => _flight.isRunning;

  /// The delay the next timer will use (exposed for tests and diagnostics).
  Duration? lastDelay;

  /// Arms the timer. Does not run the task: owners load their first data themselves.
  void start() {
    if (_started || _stopped) return;
    _started = true;
    _identity = identity?.call();
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || _isForeground(state);
    WidgetsBinding.instance.addObserver(this);
    _schedule();
  }

  /// The owner's own visibility (route current, tab selected, TickerMode). Becoming visible runs once immediately.
  void setVisible(bool visible) {
    if (_visible == visible) return;
    _visible = visible;
    if (!_started || _stopped) return;
    if (!visible) {
      _cancel();
    } else if (_foreground) {
      _runOrDefer(PollTrigger.visible);
    }
  }

  /// Runs the task now (queued behind an in-flight run, never dropped) and restarts the interval from its end.
  Future<void> refreshNow() => _run(PollTrigger.manual, queue: true);

  /// Changes the interval (e.g. realtime live → [realtimeFallbackPollInterval],
  /// dropped → back). An armed timer restarts from now with the new interval.
  void setInterval(Duration interval) {
    if (_interval == interval) return;
    _interval = interval;
    if (isScheduled) _schedule();
  }

  /// Restarts the interval from now without running anything (after the owner refreshed by other means).
  void restartInterval() {
    if (_started && !_stopped && !_flight.isRunning) _schedule();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (_stopped) return;
    final foreground = _isForeground(state);
    if (foreground == _foreground) return;
    _foreground = foreground;
    if (!foreground) {
      _cancel();
    } else if (_visible) {
      if (refreshOnResume) {
        _runOrDefer(PollTrigger.resume);
      } else {
        _schedule();
      }
    }
  }

  /// `inactive` (notification shade, permission dialog) is still the foreground; only hidden/paused/detached stop.
  static bool _isForeground(AppLifecycleState state) =>
      !ResumeGate.isBackgrounded(state);

  bool get _active => _started && !_stopped && _foreground && _visible;

  bool _identityChanged() {
    if (identity == null) return false;
    if (identity!() == _identity) return false;
    dispose();
    return true;
  }

  /// The catch-up run on becoming visible / returning to the foreground, except inside a 429/503 `Retry-After` window:
  /// then it runs when the window closes, never earlier than the server asked.
  void _runOrDefer(PollTrigger trigger) {
    if (_window?.isActive ?? false) {
      _cancel();
      _deferred = trigger;
      return;
    }
    unawaited(_run(trigger));
  }

  void _openWindow(Duration? wait) {
    _closeWindow();
    if (wait == null) return;
    final capped = wait > maxBackoff ? maxBackoff : wait;
    // 0 to +[jitter] on top (never less than the server asked), so the phones of one venue that were all deferred do
    // not catch up in the same second when the window closes, exactly like the timer path's Retry-After jitter.
    _window = Timer(capped + _scale(capped, _random.nextDouble() * jitter), () {
      _window = null;
      final trigger = _deferred;
      _deferred = null;
      if (trigger != null && _active && !_flight.isRunning && !isScheduled) {
        unawaited(_run(trigger));
      }
    });
  }

  void _closeWindow() {
    _window?.cancel();
    _window = null;
    _deferred = null;
  }

  Future<void> _run(PollTrigger trigger, {bool queue = false}) {
    _cancel();
    _deferred = null;
    if (_stopped || _identityChanged()) return Future.value();
    Future<void> body() async {
      if (_stopped || _identityChanged()) return;
      try {
        await _task(trigger);
        if (_stopped || _identityChanged()) return;
        _failures = 0;
        _retryAfter = null;
        _serverWait = null;
        _closeWindow();
        onSuccess?.call();
      } catch (error) {
        if (_stopped || _identityChanged()) return;
        if (error is ApiException && error.statusCode == 429) {
          final wait = error.retryAfter ?? defaultRetryAfter;
          // Never an immediate retry, whatever the header said.
          _retryAfter = wait < minRetryAfter ? minRetryAfter : wait;
          _serverWait = null;
          _openWindow(_retryAfter);
        } else {
          // An ordinary failure: back off from here; an older Retry-After no longer applies.
          _retryAfter = null;
          _failures++;
          // Q3: a 503 that says when to come back is still a failure (same backoff), with the server's wait as a floor.
          final serverWait = error is ApiException && error.statusCode == 503
              ? error.retryAfter
              : null;
          _serverWait = serverWait == null
              ? null
              : serverWait > maxBackoff
              ? maxBackoff
              : serverWait < minRetryAfter
              ? minRetryAfter
              : serverWait;
          _openWindow(_serverWait);
        }
        onError?.call(error);
      }
    }

    final future = queue ? _flight.run(body) : _flight.join(body);
    return future.whenComplete(() {
      if (!_flight.isRunning) _schedule();
    });
  }

  void _onTimer() {
    _timer = null;
    if (!_active) return;
    unawaited(_run(PollTrigger.timer));
  }

  void _schedule() {
    _cancel();
    if (!_active) return;
    final delay = _nextDelay();
    lastDelay = delay;
    _timer = Timer(delay, _onTimer);
  }

  Duration _nextDelay() {
    final retryAfter = _retryAfter;
    if (retryAfter != null) {
      // Never earlier than the server asked; the extra jitter spreads the recovery so phones do not return together.
      return retryAfter + _scale(retryAfter, _random.nextDouble() * jitter);
    }
    var base = interval;
    if (_failures > 0) {
      final factor = 1 << min(_failures, 20);
      final backedOff = interval * factor;
      base = backedOff > maxBackoff ? maxBackoff : backedOff;
      if (base < interval) base = interval;
    }
    final delay = base + _scale(base, (_random.nextDouble() * 2 - 1) * jitter);
    final serverWait = _serverWait;
    if (serverWait != null && delay < serverWait) {
      // Never earlier than the 503's Retry-After; the extra jitter spreads the recovery, as for a 429.
      return serverWait + _scale(serverWait, _random.nextDouble() * jitter);
    }
    return delay;
  }

  static Duration _scale(Duration d, double factor) =>
      Duration(microseconds: (d.inMicroseconds * factor).round());

  void _cancel() {
    _timer?.cancel();
    _timer = null;
  }

  /// Stops for good (owner disposed, or identity changed). In-flight results are ignored by the owner's own fencing.
  void dispose() {
    if (_stopped) return;
    _stopped = true;
    _cancel();
    _closeWindow();
    if (_started) WidgetsBinding.instance.removeObserver(this);
  }
}

import 'package:flutter/widgets.dart';

/// Owner I1 (H18 a): a refresh on returning to the app is automatic traffic,
/// so it sends `X-Crewflow-Background: 1` like the timers do; someone who
/// reopens the app and only reads does not extend their idle window (their
/// next tap or pull-to-refresh does). Every resume refresh reads this one
/// constant (through [ResumeGate] callers and [PollTrigger.resume]), so
/// setting it to `false` is the whole change to undo the rule. Switching back
/// to a tab or screen is the person's own navigation and is never marked
/// (H18 b), whatever this says.
const bool resumeRefreshIsBackground = true;

/// When a screen may refresh on returning to the app (audit F3, iPhone
/// `ResumeGate.swift`): only after the app was really in the background
/// (`hidden`, `paused` or `detached`). `inactive → resumed` is not a return:
/// on Android that is a system dialog (the location prompt during clock-in,
/// a permission sheet), the notification shade or the app switcher opened and
/// closed again, and it never refreshes.
///
/// Feed it every [AppLifecycleState]; [shouldRefresh] answers true exactly
/// once per real background → … → `resumed` return. The refresh it allows is
/// automatic, so callers send it with [resumeRefreshIsBackground].
class ResumeGate {
  bool _wasBackgrounded = false;

  bool get wasBackgrounded => _wasBackgrounded;

  /// `inactive` (notification shade, permission dialog) is still the
  /// foreground; only hidden/paused/detached are the background.
  static bool isBackgrounded(AppLifecycleState state) =>
      state != AppLifecycleState.resumed && state != AppLifecycleState.inactive;

  bool shouldRefresh(AppLifecycleState state) {
    if (isBackgrounded(state)) {
      _wasBackgrounded = true;
      return false;
    }
    if (state != AppLifecycleState.resumed || !_wasBackgrounded) return false;
    _wasBackgrounded = false;
    return true;
  }
}

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/core/polling/poll_scheduler.dart';
import 'package:rab_staff/core/polling/resume_gate.dart';

/// Audit F3 / owner I1: the one rule every resume refresh goes through.
void main() {
  const toBackground = [
    AppLifecycleState.inactive,
    AppLifecycleState.hidden,
    AppLifecycleState.paused,
  ];
  const toForeground = [
    AppLifecycleState.hidden,
    AppLifecycleState.inactive,
    AppLifecycleState.resumed,
  ];

  int refreshes(ResumeGate gate, List<AppLifecycleState> states) =>
      states.where(gate.shouldRefresh).length;

  test('inactive → resumed (system dialog, notification shade) never '
      'refreshes', () {
    final gate = ResumeGate();
    for (var i = 0; i < 5; i++) {
      expect(
        refreshes(gate, const [
          AppLifecycleState.inactive,
          AppLifecycleState.resumed,
        ]),
        0,
      );
    }
    expect(gate.wasBackgrounded, isFalse);
  });

  test('paused → resumed refreshes exactly once, on resumed', () {
    final gate = ResumeGate();
    expect(refreshes(gate, toBackground), 0);
    expect(gate.wasBackgrounded, isTrue);
    final answers = toForeground.map(gate.shouldRefresh).toList();
    expect(answers, [false, false, true]);
    // Already back: a later dialog or a repeated resumed does nothing.
    expect(gate.shouldRefresh(AppLifecycleState.resumed), isFalse);
    expect(
      refreshes(gate, const [
        AppLifecycleState.inactive,
        AppLifecycleState.resumed,
      ]),
      0,
    );
    // The next real trip refreshes once again.
    expect(refreshes(gate, [...toBackground, ...toForeground]), 1);
  });

  test('hidden alone and detached count as the background', () {
    for (final state in [
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
      AppLifecycleState.detached,
    ]) {
      final gate = ResumeGate();
      expect(gate.shouldRefresh(state), isFalse);
      expect(
        gate.shouldRefresh(AppLifecycleState.resumed),
        isTrue,
        reason: '$state',
      );
    }
  });

  test('a resume refresh is background traffic (owner I1, H18 a); the '
      "person's own navigation is not (H18 b)", () {
    expect(resumeRefreshIsBackground, isTrue);
    expect(PollTrigger.resume.isBackground, resumeRefreshIsBackground);
    expect(PollTrigger.visible.isBackground, isFalse);
    expect(PollTrigger.manual.isBackground, isFalse);
  });
}

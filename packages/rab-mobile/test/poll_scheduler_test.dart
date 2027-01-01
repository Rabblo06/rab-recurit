import 'dart:async';
import 'dart:math';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/polling/poll_scheduler.dart';
import 'package:rab_staff/core/polling/single_flight.dart';

/// Phase C1 shared polling policy (Flutter): fake time via `tester.pump`.
class _FixedRandom implements Random {
  _FixedRandom(this.value);
  double value;
  @override
  double nextDouble() => value;
  @override
  int nextInt(int max) => 0;
  @override
  bool nextBool() => false;
}

void main() {
  const interval = Duration(seconds: 30);
  final runs = <PollTrigger>[];
  Completer<void>? gate;
  Object? failWith;

  Future<void> task(PollTrigger trigger) async {
    runs.add(trigger);
    if (gate != null) await gate!.future;
    final error = failWith;
    if (error != null) throw error;
  }

  PollScheduler scheduler({
    double random = .5,
    bool refreshOnResume = true,
    Object? Function()? identity,
  }) => PollScheduler(
    interval: interval,
    task: task,
    random: _FixedRandom(random),
    refreshOnResume: refreshOnResume,
    identity: identity,
  );

  setUp(() {
    runs.clear();
    gate = null;
    failWith = null;
  });

  void lifecycle(WidgetTester tester, AppLifecycleState state) =>
      tester.binding.handleAppLifecycleStateChanged(state);

  testWidgets('interval stays within ±20 % jitter', (tester) async {
    for (final (random, expected) in [
      (0.0, const Duration(seconds: 24)),
      (.5, const Duration(seconds: 30)),
      (.999999, const Duration(seconds: 36)),
    ]) {
      runs.clear();
      final poll = scheduler(random: random)..start();
      expect(
        poll.lastDelay!.inMilliseconds,
        closeTo(expected.inMilliseconds, 1),
      );
      await tester.pump(poll.lastDelay! - const Duration(milliseconds: 1));
      expect(runs, isEmpty);
      await tester.pump(const Duration(milliseconds: 2));
      expect(runs, [PollTrigger.timer]);
      poll.dispose();
    }
  });

  testWidgets('real Random never leaves the jitter window', (tester) async {
    for (var i = 0; i < 200; i++) {
      final poll = PollScheduler(
        interval: interval,
        task: task,
        random: Random(i),
      )..start();
      expect(poll.lastDelay!, greaterThanOrEqualTo(interval * .8));
      expect(poll.lastDelay!, lessThanOrEqualTo(interval * 1.2));
      poll.dispose();
    }
  });

  testWidgets('timer and resume runs are background; visible/manual are not', (
    tester,
  ) async {
    expect(PollTrigger.timer.isBackground, isTrue);
    // Owner I1 (H18 a): returning from the background is automatic traffic.
    expect(PollTrigger.resume.isBackground, isTrue);
    expect(PollTrigger.visible.isBackground, isFalse);
    expect(PollTrigger.manual.isBackground, isFalse);
  });

  testWidgets('no overlap: the next delay starts after a slow run ends', (
    tester,
  ) async {
    final poll = scheduler()..start();
    gate = Completer<void>();
    await tester.pump(interval);
    expect(runs, [PollTrigger.timer]);
    // The run hangs for five intervals: nothing else starts meanwhile.
    await tester.pump(interval * 5);
    expect(runs, hasLength(1));
    expect(poll.isScheduled, isFalse);
    gate!.complete();
    gate = null;
    await tester.pump();
    expect(poll.isScheduled, isTrue);
    await tester.pump(interval);
    expect(runs, hasLength(2));
    poll.dispose();
  });

  testWidgets('a manual refresh during a run is queued, never dropped', (
    tester,
  ) async {
    final poll = scheduler()..start();
    gate = Completer<void>();
    await tester.pump(interval);
    var manualDone = false;
    unawaited(poll.refreshNow().then((_) => manualDone = true));
    await tester.pump();
    expect(runs, [PollTrigger.timer]);
    gate!.complete();
    gate = null;
    await tester.pump();
    expect(runs, [PollTrigger.timer, PollTrigger.manual]);
    expect(manualDone, isTrue);
    poll.dispose();
  });

  testWidgets('backgrounded: no timer at all; resume refreshes once', (
    tester,
  ) async {
    final poll = scheduler()..start();
    lifecycle(tester, AppLifecycleState.inactive);
    lifecycle(tester, AppLifecycleState.hidden);
    lifecycle(tester, AppLifecycleState.paused);
    expect(poll.isScheduled, isFalse);
    await tester.pump(const Duration(minutes: 10));
    expect(runs, isEmpty);
    lifecycle(tester, AppLifecycleState.hidden);
    lifecycle(tester, AppLifecycleState.inactive);
    lifecycle(tester, AppLifecycleState.resumed);
    await tester.pump();
    expect(runs, [PollTrigger.resume]);
    expect(poll.isScheduled, isTrue);
    await tester.pump(interval);
    expect(runs, [PollTrigger.resume, PollTrigger.timer]);
    poll.dispose();
  });

  testWidgets('inactive alone (notification shade) does not stop polling', (
    tester,
  ) async {
    final poll = scheduler()..start();
    lifecycle(tester, AppLifecycleState.inactive);
    await tester.pump(interval);
    expect(runs, [PollTrigger.timer]);
    lifecycle(tester, AppLifecycleState.resumed);
    await tester.pump();
    expect(runs, [PollTrigger.timer], reason: 'no extra resume refresh');
    poll.dispose();
  });

  testWidgets('refreshOnResume false only re-arms the timer', (tester) async {
    final poll = scheduler(refreshOnResume: false)..start();
    lifecycle(tester, AppLifecycleState.paused);
    lifecycle(tester, AppLifecycleState.resumed);
    await tester.pump();
    expect(runs, isEmpty);
    expect(poll.isScheduled, isTrue);
    poll.dispose();
  });

  testWidgets('hidden screen: no timer; visible again refreshes once', (
    tester,
  ) async {
    final poll = scheduler()..start();
    poll.setVisible(false);
    await tester.pump(const Duration(minutes: 10));
    expect(runs, isEmpty);
    poll.setVisible(true);
    await tester.pump();
    expect(runs, [PollTrigger.visible]);
    // Resuming the app while hidden does not poll either.
    poll.setVisible(false);
    lifecycle(tester, AppLifecycleState.paused);
    lifecycle(tester, AppLifecycleState.resumed);
    await tester.pump(const Duration(minutes: 2));
    expect(runs, [PollTrigger.visible]);
    poll.dispose();
  });

  testWidgets('429 waits Retry-After (never less), then recovers', (
    tester,
  ) async {
    final poll = scheduler(random: 0)..start();
    failWith = ApiException(
      429,
      'Too many requests.',
      retryAfterSeconds: 90,
      retryAfter: const Duration(seconds: 90),
    );
    await tester.pump(interval * .8);
    expect(runs, hasLength(1));
    failWith = null;
    await tester.pump(const Duration(seconds: 89));
    expect(runs, hasLength(1), reason: 'still inside Retry-After');
    await tester.pump(const Duration(seconds: 2));
    expect(runs, hasLength(2));
    // Healthy again: back to the normal interval.
    expect(poll.lastDelay, interval * .8);
    poll.dispose();
  });

  testWidgets(
    'a later non-429 failure backs off; the old Retry-After is gone',
    (tester) async {
      final poll = scheduler(random: 0)..start();
      failWith = ApiException(
        429,
        'Too many requests.',
        retryAfterSeconds: 90,
        retryAfter: const Duration(seconds: 90),
      );
      await tester.pump(interval * .8);
      expect(runs, hasLength(1));
      failWith = ApiException(503, 'Unavailable.');
      await tester.pump(const Duration(seconds: 91));
      expect(runs, hasLength(2));
      // One ordinary failure: interval ×2 (jitter factor .8), not 90 s again.
      expect(poll.lastDelay, interval * 2 * .8);
      poll.dispose();
    },
  );

  testWidgets('429 without Retry-After waits the 30 s default plus jitter', (
    tester,
  ) async {
    final poll = scheduler(random: .999999)..start();
    failWith = ApiException(429, 'Too many requests.', retryAfterSeconds: 60);
    await tester.pump(interval * 1.2);
    expect(runs, hasLength(1));
    expect(poll.lastDelay!, greaterThanOrEqualTo(const Duration(seconds: 30)));
    expect(poll.lastDelay!, lessThanOrEqualTo(const Duration(seconds: 36)));
    poll.dispose();
  });

  group('Q3: a 503 with Retry-After', () {
    ApiException unavailable(Duration? retryAfter) => ApiException(
      503,
      'This is temporarily unavailable.',
      retryAfter: retryAfter,
      body: const {'code': 'RATE_LIMIT_UNAVAILABLE'},
    );

    testWidgets(
      'waits the server\'s time when it is longer than the backoff, then recovers',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(seconds: 90));
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        // The ordinary first backoff would be 60 s × 0.8 = 48 s; the server asked for 90 s, so 90 s (+0 jitter).
        expect(poll.lastDelay, const Duration(seconds: 90));
        expect(poll.failures, 1, reason: 'still counted as a failure');
        failWith = null;
        await tester.pump(const Duration(seconds: 89));
        expect(runs, hasLength(1), reason: 'still inside Retry-After');
        await tester.pump(const Duration(seconds: 2));
        expect(runs, hasLength(2));
        expect(poll.failures, 0);
        expect(
          poll.lastDelay,
          interval * .8,
          reason: 'healthy again: normal interval, the 503 wait is gone',
        );
        poll.dispose();
      },
    );

    testWidgets(
      'a Retry-After shorter than the backoff never makes polling faster',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(
          const Duration(seconds: 5),
        ); // what RabThrottlerGuard sends on RATE_LIMIT_UNAVAILABLE
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        expect(
          poll.lastDelay,
          interval * 2 * .8,
          reason: 'the ordinary backoff, unchanged',
        );
        poll.dispose();
      },
    );

    testWidgets(
      'a huge Retry-After is capped at maxBackoff (5 min), so a bad header cannot park polling',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(days: 3));
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        expect(poll.lastDelay, const Duration(minutes: 5));
        poll.dispose();
      },
    );

    testWidgets(
      'without Retry-After: the ordinary backoff, exactly as before',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(null);
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        expect(poll.lastDelay, interval * 2 * .8);
        poll.dispose();
      },
    );

    testWidgets(
      'another status with a Retry-After (500) is ignored: ordinary backoff',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = ApiException(
          500,
          'Server error.',
          retryAfter: const Duration(seconds: 90),
        );
        await tester.pump(interval * .8);
        expect(poll.lastDelay, interval * 2 * .8);
        poll.dispose();
      },
    );

    testWidgets('a later failure without Retry-After drops the old 503 wait', (
      tester,
    ) async {
      final poll = scheduler(random: 0)..start();
      failWith = unavailable(const Duration(seconds: 200));
      await tester.pump(interval * .8);
      expect(poll.lastDelay, const Duration(seconds: 200));
      failWith = unavailable(null);
      await tester.pump(const Duration(seconds: 200));
      expect(runs, hasLength(2));
      expect(
        poll.lastDelay,
        interval * 4 * .8,
        reason: 'second failure: ×4 backoff, no 200 s floor',
      );
      poll.dispose();
    });

    testWidgets(
      'a long outage of 503s: doubling factors 2/4/8/16 × the poll interval, cap 5 min, the Retry-After only a floor',
      (tester) async {
        // random .5 = no jitter. A 5 s Retry-After (RATE_LIMIT_UNAVAILABLE) is below every step, so the steps are unchanged.
        final poll = scheduler()..start();
        failWith = unavailable(const Duration(seconds: 5));
        final delays = <Duration>[];
        for (var i = 0; i < 6; i++) {
          await tester.pump(poll.lastDelay!);
          delays.add(poll.lastDelay!);
        }
        expect(delays, [
          interval * 2,
          interval * 4,
          interval * 8,
          const Duration(minutes: 5), // ×16 = 8 min, capped
          const Duration(minutes: 5),
          const Duration(minutes: 5),
        ]);
        expect(poll.failures, 6);
        poll.dispose();
      },
    );

    testWidgets(
      'a Retry-After between two steps lifts only that step; the next failure goes back to the doubling',
      (tester) async {
        final poll = scheduler()..start();
        failWith = unavailable(const Duration(seconds: 100));
        await tester.pump(poll.lastDelay!);
        // Step 1 would be 60 s: the server asked for 100 s, so at least 100 s (+ up to 20 % jitter, here +10 %).
        expect(poll.lastDelay, const Duration(seconds: 110));
        await tester.pump(poll.lastDelay!);
        // Step 2 is 120 s, above the 100 s floor: the ordinary step.
        expect(poll.lastDelay, interval * 4);
        poll.dispose();
      },
    );

    testWidgets(
      'a Retry-After of exactly 5 min is honoured; anything longer waits 5 min (the existing maxBackoff)',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(minutes: 5));
        await tester.pump(interval * .8);
        expect(poll.lastDelay, const Duration(minutes: 5));
        failWith = unavailable(const Duration(minutes: 5, seconds: 1));
        await tester.pump(poll.lastDelay!);
        expect(poll.lastDelay, const Duration(minutes: 5));
        poll.dispose();
      },
    );

    testWidgets(
      'becoming visible inside a 503 Retry-After window waits for the window, then runs once',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(seconds: 90));
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        failWith = null;
        poll.setVisible(false);
        await tester.pump(const Duration(seconds: 10));
        poll.setVisible(true);
        await tester.pump(const Duration(seconds: 79));
        expect(runs, hasLength(1), reason: 'no catch-up run inside the server\'s 90 s');
        await tester.pump(const Duration(seconds: 2));
        expect(runs, [PollTrigger.timer, PollTrigger.visible]);
        expect(poll.failures, 0);
        await tester.pump(const Duration(seconds: 24));
        expect(runs, hasLength(3), reason: 'then the normal interval (24 s here), no extra run');
        poll.dispose();
      },
    );

    testWidgets(
      'the deferred catch-up run gets 0 to +20 % jitter when the window closes, never less than the Retry-After',
      (tester) async {
        for (final (random, expected) in [
          (0.0, const Duration(seconds: 90)),
          (.5, const Duration(seconds: 99)),
          (.999999, const Duration(seconds: 108)),
        ]) {
          runs.clear();
          failWith = null;
          final poll = scheduler(random: random)..start();
          failWith = unavailable(const Duration(seconds: 90));
          await tester.pump(poll.lastDelay!);
          expect(runs, hasLength(1));
          failWith = null;
          poll.setVisible(false);
          poll.setVisible(true);
          await tester.pump(expected - const Duration(milliseconds: 2));
          expect(
            runs,
            hasLength(1),
            reason: 'random $random: not before ${expected.inSeconds} s (never below the 90 s Retry-After)',
          );
          await tester.pump(const Duration(milliseconds: 4));
          expect(runs, [PollTrigger.timer, PollTrigger.visible]);
          poll.dispose();
        }
      },
    );

    testWidgets(
      'returning to the foreground inside a 429 Retry-After window waits for the window, then runs once',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = ApiException(
          429,
          'Too many requests.',
          retryAfterSeconds: 60,
          retryAfter: const Duration(seconds: 60),
        );
        await tester.pump(interval * .8);
        expect(runs, hasLength(1));
        failWith = null;
        lifecycle(tester, AppLifecycleState.paused);
        await tester.pump(const Duration(seconds: 10));
        lifecycle(tester, AppLifecycleState.resumed);
        await tester.pump(const Duration(seconds: 49));
        expect(runs, hasLength(1), reason: 'no resume run inside the server\'s 60 s');
        await tester.pump(const Duration(seconds: 2));
        expect(runs, [PollTrigger.timer, PollTrigger.resume]);
        poll.dispose();
      },
    );

    testWidgets(
      'hidden again before the window closes: nothing runs; visible after it closes runs at once',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(seconds: 90));
        await tester.pump(interval * .8);
        failWith = null;
        poll.setVisible(false);
        poll.setVisible(true);
        poll.setVisible(false);
        await tester.pump(const Duration(seconds: 100));
        expect(runs, hasLength(1), reason: 'hidden when the window closed');
        poll.setVisible(true);
        await tester.pump();
        expect(runs, [PollTrigger.timer, PollTrigger.visible]);
        poll.dispose();
      },
    );

    testWidgets(
      'a 503 without Retry-After opens no window: becoming visible runs at once, as before',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(null);
        await tester.pump(interval * .8);
        failWith = null;
        poll.setVisible(false);
        await tester.pump(const Duration(seconds: 1));
        poll.setVisible(true);
        await tester.pump();
        expect(runs, [PollTrigger.timer, PollTrigger.visible]);
        poll.dispose();
      },
    );

    testWidgets(
      'pull to refresh (refreshNow) inside the window still runs now: it is the person\'s own action',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(seconds: 90));
        await tester.pump(interval * .8);
        failWith = null;
        await poll.refreshNow();
        expect(runs, [PollTrigger.timer, PollTrigger.manual]);
        poll.dispose();
      },
    );

    testWidgets(
      'a 429 after a 503 uses its own Retry-After (the 429 path is unchanged)',
      (tester) async {
        final poll = scheduler(random: 0)..start();
        failWith = unavailable(const Duration(seconds: 200));
        await tester.pump(interval * .8);
        failWith = ApiException(
          429,
          'Too many requests.',
          retryAfterSeconds: 7,
          retryAfter: const Duration(seconds: 7),
        );
        await tester.pump(const Duration(seconds: 200));
        expect(runs, hasLength(2));
        expect(poll.lastDelay, const Duration(seconds: 7));
        poll.dispose();
      },
    );
  });

  testWidgets('failures back off ×2 up to 5 min, reset by a success', (
    tester,
  ) async {
    final poll = scheduler()..start();
    failWith = ApiException(503, 'Unavailable');
    final delays = <Duration>[];
    for (var i = 0; i < 6; i++) {
      await tester.pump(poll.lastDelay!);
      delays.add(poll.lastDelay!);
    }
    expect(delays, [
      const Duration(seconds: 60),
      const Duration(seconds: 120),
      const Duration(seconds: 240),
      const Duration(minutes: 5),
      const Duration(minutes: 5),
      const Duration(minutes: 5),
    ]);
    expect(poll.failures, 6);
    failWith = null;
    await tester.pump(poll.lastDelay!);
    expect(poll.failures, 0);
    expect(poll.lastDelay, interval);
    poll.dispose();
  });

  testWidgets('identity change stops the scheduler for good', (tester) async {
    var identity = 1;
    final poll = scheduler(identity: () => identity)..start();
    await tester.pump(interval);
    expect(runs, hasLength(1));
    identity = 2;
    await tester.pump(interval);
    expect(runs, hasLength(1), reason: 'never runs under the new identity');
    expect(poll.isScheduled, isFalse);
    lifecycle(tester, AppLifecycleState.paused);
    lifecycle(tester, AppLifecycleState.resumed);
    poll.setVisible(false);
    poll.setVisible(true);
    await poll.refreshNow();
    await tester.pump(interval * 3);
    expect(runs, hasLength(1));
  });

  testWidgets('setInterval re-arms from now (realtime live → 120 s, back)', (
    tester,
  ) async {
    final poll = scheduler()..start();
    await tester.pump(const Duration(seconds: 20));
    poll.setInterval(realtimeFallbackPollInterval);
    await tester.pump(const Duration(seconds: 119));
    expect(runs, isEmpty);
    await tester.pump(const Duration(seconds: 2));
    expect(runs, [PollTrigger.timer]);
    poll.setInterval(interval);
    await tester.pump(interval);
    expect(runs, hasLength(2));
    poll.dispose();
  });

  testWidgets('dispose cancels the timer', (tester) async {
    final poll = scheduler()..start();
    poll.dispose();
    await tester.pump(interval * 3);
    expect(runs, isEmpty);
  });

  test('SingleFlight: run queues one shared follow-up; join shares', () async {
    final flight = SingleFlight();
    var calls = 0;
    final first = Completer<void>();
    Future<void> slow() async {
      calls++;
      await first.future;
    }

    Future<void> fast() async => calls++;

    final a = flight.run(slow);
    final b = flight.run(fast);
    final c = flight.run(fast);
    final d = flight.join(fast);
    expect(identical(b, c), isTrue);
    expect(identical(c, d), isTrue);
    expect(calls, 1);
    first.complete();
    await Future.wait([a, b, c, d]);
    expect(calls, 2, reason: 'one queued follow-up, shared');
    expect(flight.isRunning, isFalse);
    await flight.join(fast);
    expect(calls, 3);
  });

  testWidgets('F4: a 429 with Retry-After 0 still waits at least 1 s', (
    tester,
  ) async {
    final poll = scheduler(random: 0)..start();
    failWith = ApiException(
      429,
      'Too many requests.',
      retryAfter: Duration.zero,
    );
    await tester.pump(interval * .8);
    expect(runs, hasLength(1));
    failWith = null;
    await tester.pump(const Duration(milliseconds: 999));
    expect(runs, hasLength(1), reason: 'floored at 1 s');
    await tester.pump(const Duration(milliseconds: 2));
    expect(runs, hasLength(2));
    poll.dispose();
  });

  test('F4: Retry-After 0, negative or a past date parses to 1 s', () {
    expect(parseRetryAfter('0'), const Duration(seconds: 1));
    expect(parseRetryAfter('-5'), const Duration(seconds: 1));
    expect(
      parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT'),
      const Duration(seconds: 1),
    );
    expect(parseRetryAfter('7'), const Duration(seconds: 7));
    expect(parseRetryAfter(null), isNull);
  });
}

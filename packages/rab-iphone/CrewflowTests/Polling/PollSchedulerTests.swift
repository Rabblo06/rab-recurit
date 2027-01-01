import XCTest
@testable import Crewflow

/// The Phase C1 polling policy (`PollScheduler`, `SingleFlight`) against a
/// virtual clock. Mirrors the Flutter `poll_scheduler_test.dart` cases.
///
/// Written, not run (no macOS here): never compiled or executed.
@MainActor
final class PollSchedulerTests: XCTestCase {
    private func makeScheduler(
        clock: VirtualClock,
        interval: TimeInterval = 30,
        random: Double = 0.5,
        refreshOnResume: Bool = true
    ) -> PollScheduler {
        PollScheduler(interval: interval, refreshOnResume: refreshOnResume, random: { random }, sleeper: clock.sleeper, now: { clock.now })
    }

    // MARK: Interval and jitter

    func testIntervalIsExactWithoutJitterAndRunsOnTheTimer() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        XCTAssertEqual(poll.lastDelay, 30)
        await waitUntil { clock.pending == 1 }

        clock.advance(29.9)
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty, "not before the interval")

        clock.advance(0.2)
        await waitUntil { probe.triggers.count == 1 }
        XCTAssertEqual(probe.triggers, [.timer])
        XCTAssertTrue(PollTrigger.timer.isBackground, "timer runs are background traffic")
        await waitUntil { clock.pending == 1 }
        XCTAssertEqual(clock.requested.count, 2, "re-armed after the run, never overlapping it")
    }

    func testJitterStaysWithinPlusMinusTwentyPercent() async {
        let clock = VirtualClock()
        let low = makeScheduler(clock: clock, random: 0)
        let high = makeScheduler(clock: clock, random: 0.999_999)
        XCTAssertEqual(low.nextDelay(), 24, accuracy: 0.001)
        XCTAssertEqual(high.nextDelay(), 36, accuracy: 0.001)
        for value in stride(from: 0.0, to: 1.0, by: 0.05) {
            let poll = makeScheduler(clock: clock, random: value)
            let delay = poll.nextDelay()
            XCTAssertGreaterThanOrEqual(delay, 24 - 0.001)
            XCTAssertLessThanOrEqual(delay, 36 + 0.001)
        }
    }

    // MARK: Foreground / visibility

    func testHiddenScreenHasNoTimerAndBecomingVisibleRefreshesOnce() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true, visible: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        poll.setVisible(false)
        await waitUntil { clock.pending == 0 }
        XCTAssertFalse(poll.isScheduled)
        clock.advance(600)
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty, "a hidden tab never polls")

        poll.setVisible(true)
        await waitUntil { probe.triggers.count == 1 }
        XCTAssertEqual(probe.triggers, [.visible])
        XCTAssertFalse(PollTrigger.visible.isBackground, "becoming visible is the person's own activity")
        await waitUntil { poll.isScheduled }
    }

    func testBackgroundStopsAndResumeRefreshesImmediately() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        poll.setForeground(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(600)
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty, "a backgrounded app never polls")

        poll.setForeground(true)
        await waitUntil { probe.triggers == [.resume] }
        XCTAssertTrue(PollTrigger.resume.isBackground, "a resume refresh is automatic traffic (owner I1)")
    }

    func testResumeOnlyReArmsWhenTheOwnerRefreshesItself() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock, refreshOnResume: false)
        await poll.start(foreground: true) { try await probe.run($0) }
        poll.setForeground(false)
        await waitUntil { clock.pending == 0 }
        poll.setForeground(true)
        await waitUntil { clock.pending == 1 }
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty)
    }

    // MARK: Single flight

    func testRunsNeverOverlapAndAManualRefreshIsQueuedNotDropped() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let gate = Latch()
        probe.gate = gate
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        clock.advance(30)
        await waitUntil { probe.running == 1 }
        // While the timer run is held open: a visibility flip joins it, a
        // manual refresh queues ONE follow-up.
        poll.setVisible(false)
        poll.setVisible(true)
        let manual = Task { await poll.refreshNow() }
        await settle()
        XCTAssertEqual(probe.triggers, [.timer], "nothing starts while a run is in flight")

        await gate.open()
        await manual.value
        XCTAssertEqual(probe.triggers, [.timer, .manual], "the queued manual run happened after, exactly once")
        XCTAssertEqual(probe.maxConcurrent, 1)
    }

    func testSingleFlightJoinSharesAndRunQueuesAfter() async {
        let flight = SingleFlight()
        let gate = Latch()
        let runs = Recorder()
        let first = Task { await flight.run { runs.add("first"); await gate.wait() } }
        await waitUntil { runs.items.count == 1 }
        let joined = Task { await flight.join { runs.add("joined") } }
        await settle()
        let queuedA = Task { await flight.run { runs.add("queuedA") } }
        await settle()
        let queuedB = Task { await flight.run { runs.add("queuedB") } }
        await settle()
        XCTAssertEqual(runs.items, ["first"])
        await gate.open()
        await first.value
        await joined.value
        await queuedA.value
        await queuedB.value
        XCTAssertEqual(runs.items, ["first", "queuedB"], "join shares; queued callers share ONE follow-up (the last)")
        XCTAssertFalse(flight.isRunning)
    }

    // MARK: 429 and backoff

    func testRateLimitWaitsRetryAfterNeverLess() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.from(
            status: 429,
            payload: ServerErrorPayload(message: "Too many requests"),
            retryAfter: "45"
        )
        let poll = makeScheduler(clock: clock, random: 0.999_999)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        clock.advance(36)
        await waitUntil { probe.triggers.count == 1 }
        await waitUntil { clock.pending == 1 }

        let wait = poll.lastDelay ?? 0
        XCTAssertGreaterThanOrEqual(wait, 45, "never earlier than the server asked")
        XCTAssertLessThanOrEqual(wait, 45 * 1.2 + 0.001, "at most +20 % recovery jitter")
        XCTAssertEqual(poll.failures, 0, "a 429 is not counted as a backoff failure")
        XCTAssertEqual(poll.retryAfter, 45)
    }

    func testFailuresBackOffExponentiallyCappedAndResetOnSuccess() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.server(status: 503)
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        var delays: [TimeInterval] = []
        for step in 1...5 {
            let wait = poll.lastDelay ?? 0
            clock.advance(wait)
            await waitUntil { probe.triggers.count == step }
            await waitUntil { poll.failures == step && clock.pending == 1 }
            delays.append(poll.lastDelay ?? 0)
        }
        XCTAssertEqual(delays, [60, 120, 240, 300, 300], "×2 per failure, capped at 5 min")

        probe.failure = nil
        clock.advance(poll.lastDelay ?? 0)
        await waitUntil { probe.triggers.count == 6 }
        await waitUntil { poll.failures == 0 && clock.pending == 1 }
        XCTAssertEqual(poll.lastDelay, 30, "the first success resets the backoff")
    }

    // MARK: 503 Retry-After (parity with Flutter #576)

    /// Starts a scheduler (interval 30 s, jitter factor from `random`) whose
    /// first timer run fails with `failure`; returns once it re-armed.
    private func failOnce(
        _ failure: Error,
        random: Double = 0
    ) async -> (poll: PollScheduler, probe: PollProbe, clock: VirtualClock) {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = failure
        let poll = makeScheduler(clock: clock, random: random)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        clock.advance(poll.lastDelay ?? 0)
        await waitUntil { probe.triggers.count == 1 }
        await waitUntil { poll.failures == 1 && clock.pending == 1 }
        return (poll, probe, clock)
    }

    func testA503RetryAfterAboveTheBackoffIsHonouredThenClearedBySuccess() async {
        let (poll, probe, clock) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 90))
        XCTAssertEqual(poll.lastDelay ?? 0, 90, accuracy: 0.001, "the server's 90 s, not the 48 s jittered backoff")
        XCTAssertEqual(poll.failures, 1, "still a counted failure")
        XCTAssertEqual(poll.unavailableFloor, 90)

        probe.failure = nil
        clock.advance(poll.lastDelay ?? 0)
        await waitUntil { probe.triggers.count == 2 }
        await waitUntil { poll.failures == 0 && clock.pending == 1 }
        XCTAssertNil(poll.unavailableFloor, "a success clears it")
        XCTAssertEqual(poll.lastDelay ?? 0, 24, accuracy: 0.001, "back to the interval (−20 % jitter at random 0)")
    }

    func testA503RetryAfterAboveTheBackoffIsJitteredOnlyLater() async {
        let (poll, _, _) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 90), random: 0.999_999)
        XCTAssertGreaterThanOrEqual(poll.lastDelay ?? 0, 90)
        XCTAssertLessThanOrEqual(poll.lastDelay ?? 0, 90 * 1.2 + 0.001)
    }

    func testAShort503RetryAfterNeverSpeedsPollingUp() async {
        let (poll, _, _) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 5))
        XCTAssertEqual(poll.lastDelay ?? 0, 48, accuracy: 0.001, "the ordinary jittered backoff (60 s −20 %)")
    }

    func testTheJitteredBackoffNeverLandsUnderA503RetryAfter() async {
        let (poll, _, _) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 55))
        XCTAssertEqual(poll.lastDelay ?? 0, 55, accuracy: 0.001, "48 s jittered backoff, raised to the server's 55 s")
    }

    func testAHuge503RetryAfterIsCappedAtMaxBackoff() async {
        let (poll, _, _) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 3 * 24 * 3600))
        XCTAssertEqual(poll.unavailableFloor, 300)
        XCTAssertEqual(poll.lastDelay ?? 0, 300, accuracy: 0.001, "at most 5 minutes, today's backoff ceiling")
    }

    func testA503WithoutRetryAfterOrA500KeepsTheOrdinaryBackoff() async {
        let (plain, _, _) = await failOnce(APIError.server(status: 503))
        XCTAssertNil(plain.unavailableFloor)
        XCTAssertEqual(plain.lastDelay ?? 0, 48, accuracy: 0.001)
        let (other, _, _) = await failOnce(APIError.server(status: 500, retryAfterSeconds: 90))
        XCTAssertNil(other.unavailableFloor, "only a 503's Retry-After is read")
        XCTAssertEqual(other.lastDelay ?? 0, 48, accuracy: 0.001)
    }

    func testALaterFailureDropsTheOldWaitAndA429UsesItsOwn() async {
        let (poll, probe, clock) = await failOnce(APIError.server(status: 503, retryAfterSeconds: 200))
        XCTAssertEqual(poll.lastDelay ?? 0, 200, accuracy: 0.001)

        probe.failure = APIError.server(status: 503)
        clock.advance(poll.lastDelay ?? 0)
        await waitUntil { probe.triggers.count == 2 }
        await waitUntil { poll.failures == 2 && clock.pending == 1 }
        XCTAssertNil(poll.unavailableFloor)
        XCTAssertEqual(poll.lastDelay ?? 0, 96, accuracy: 0.001, "the ordinary backoff (120 s −20 %)")

        probe.failure = APIError.rateLimited(retryAfterSeconds: 40, message: "x")
        clock.advance(poll.lastDelay ?? 0)
        await waitUntil { probe.triggers.count == 3 }
        await waitUntil { poll.retryAfter == 40 && clock.pending == 1 }
        XCTAssertNil(poll.unavailableFloor)
        XCTAssertEqual(poll.lastDelay ?? 0, 40, accuracy: 0.001, "the 429's own Retry-After")
    }

    // Owner 1 Jan 16:00 re-check against Element/Matrix: wait at least what
    // the server asks, doubling factors 2/4/8/16 × the poll interval, capped
    // at the existing 5 minutes.

    /// An HTTP-date Retry-After (parsed by `APIError.from`) gets the same
    /// floor and the same 5-minute cap as delta-seconds.
    func testAnHTTPDate503RetryAfterIsHonouredAndCapped() async {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        let body = ServerErrorPayload(message: "x")

        let soon = APIError.from(status: 503, payload: body, retryAfter: formatter.string(from: now.addingTimeInterval(90)), now: now)
        let (poll, _, _) = await failOnce(soon)
        XCTAssertEqual(poll.unavailableFloor, 90)
        XCTAssertEqual(poll.lastDelay ?? 0, 90, accuracy: 0.001, "the date's 90 s, not the 48 s jittered backoff")

        let far = APIError.from(status: 503, payload: body, retryAfter: formatter.string(from: now.addingTimeInterval(2 * 24 * 3600)), now: now)
        let (capped, _, _) = await failOnce(far)
        XCTAssertEqual(capped.unavailableFloor, 300)
        XCTAssertEqual(capped.lastDelay ?? 0, 300, accuracy: 0.001, "a date 2 days ahead waits at most 5 minutes")
    }

    /// A short Retry-After on every failure leaves the backoff steps exactly
    /// as they are: ×2, ×4, ×8, ×16 the 30 s interval, capped at 300 s
    /// (random 0.5 = no jitter).
    func testAShort503RetryAfterKeepsTheDoublingStepsAndTheCap() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.server(status: 503, retryAfterSeconds: 5)
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        var delays: [TimeInterval] = []
        for step in 1...5 {
            clock.advance(poll.lastDelay ?? 0)
            await waitUntil { probe.triggers.count == step }
            await waitUntil { poll.failures == step && clock.pending == 1 }
            delays.append(poll.lastDelay ?? 0)
        }
        XCTAssertEqual(delays, [60, 120, 240, 300, 300], "the same steps as with no header")
    }

    /// At the 5-minute ceiling the backoff's −20 % jitter would land under a
    /// capped 503 wait; the floor keeps every wait at 300 s (random 0).
    func testAtTheCeilingTheJitterNeverLandsUnderTheCappedRetryAfter() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.server(status: 503, retryAfterSeconds: 3600)
        let poll = makeScheduler(clock: clock, random: 0)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        var delays: [TimeInterval] = []
        for step in 1...5 {
            clock.advance(poll.lastDelay ?? 0)
            await waitUntil { probe.triggers.count == step }
            await waitUntil { poll.failures == step && clock.pending == 1 }
            delays.append(poll.lastDelay ?? 0)
        }
        XCTAssertEqual(delays, [300, 300, 300, 300, 300], "never under the server's wait, never over the 5-minute cap")
        XCTAssertEqual(poll.unavailableFloor, 300)
    }

    // MARK: #598 G2: no visible / resume run inside the server's wait

    /// The first timer run (at t = 30 s: the first delay is exactly 30 s at
    /// random 0.5, and the helper advances that far) fails with `failure`;
    /// returns once the scheduler re-armed. `random` applies from then on.
    private func failFirstTimerRun(
        _ failure: Error,
        random: Double = 0.5,
        refreshOnResume: Bool = true
    ) async -> (poll: PollScheduler, probe: PollProbe, clock: VirtualClock) {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = failure
        let randomBox = RandomBox(0.5)
        let poll = PollScheduler(interval: 30, refreshOnResume: refreshOnResume, random: { randomBox.value },
                                 sleeper: clock.sleeper, now: { clock.now })
        await poll.start(foreground: true, visible: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        randomBox.value = random
        clock.advance(30)
        await waitUntil { probe.triggers.count == 1 }
        await waitUntil { (poll.failures == 1 || poll.retryAfter != nil) && clock.pending == 1 }
        return (poll, probe, clock)
    }

    func testBecomingVisibleInsideA429WaitReArmsForTheRestInsteadOfRunning() async {
        let (poll, probe, clock) = await failFirstTimerRun(APIError.rateLimited(retryAfterSeconds: 120, message: "x"))
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 150, accuracy: 0.001, "t = 30 s + the server's 120 s")

        poll.setVisible(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(40) // t = 70 s
        poll.setVisible(true)
        await waitUntil { clock.pending == 1 }
        await settle()
        XCTAssertEqual(probe.triggers, [.timer], "nothing is sent inside the server's wait")
        XCTAssertEqual(poll.lastDelay ?? 0, 92, accuracy: 0.001, "re-armed for the 80 s left of it, + 10 % of the 120 s wait as jitter")

        clock.advance(91.9)
        await settle()
        XCTAssertEqual(probe.triggers.count, 1, "not before the wait ends")
        clock.advance(0.2)
        await waitUntil { probe.triggers.count == 2 }
        XCTAssertEqual(probe.triggers.last, .timer)
    }

    func testAResumeInsideA503WaitReArmsForTheRestInsteadOfRunning() async {
        let (poll, probe, clock) = await failFirstTimerRun(APIError.server(status: 503, retryAfterSeconds: 90))
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 120, accuracy: 0.001, "t = 30 s + the server's 90 s")

        poll.setForeground(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(50) // t = 80 s
        poll.setForeground(true)
        await waitUntil { clock.pending == 1 }
        await settle()
        XCTAssertEqual(probe.triggers, [.timer], "no resume run inside the server's wait")
        XCTAssertEqual(poll.lastDelay ?? 0, 49, accuracy: 0.001, "re-armed for the 40 s left of it, + 10 % of the 90 s wait as jitter")

        probe.failure = nil
        clock.advance(49)
        await waitUntil { probe.triggers.count == 2 }
        await waitUntil { poll.failures == 0 && clock.pending == 1 }
        XCTAssertNil(poll.serverWaitEnds, "a success clears it")
    }

    func testOnceTheWaitHasPassedBecomingVisibleOrResumingRunsAtOnce() async {
        let (poll, probe, clock) = await failFirstTimerRun(APIError.server(status: 503, retryAfterSeconds: 5))
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 35, accuracy: 0.001)

        poll.setVisible(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(10) // t = 40 s, past the 5 s wait
        poll.setVisible(true)
        await waitUntil { probe.triggers.count == 2 }
        XCTAssertEqual(probe.triggers.last, .visible, "the server's wait is over: the person's return refreshes at once")

        await waitUntil { poll.failures == 2 && clock.pending == 1 }
        poll.setForeground(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(10) // past the new 5 s wait
        poll.setForeground(true)
        await waitUntil { probe.triggers.count == 3 }
        XCTAssertEqual(probe.triggers.last, .resume)
    }

    /// Opt-1: the re-armed poll after the window is jittered, but never
    /// earlier than the server asked (random 0: exactly the rest; random ~1:
    /// at most +20 % of the wait later).
    func testTheReArmIsJitteredButNeverEarlierThanTheServerAsked() async {
        let (early, _, earlyClock) = await failFirstTimerRun(APIError.rateLimited(retryAfterSeconds: 100, message: "x"), random: 0)
        early.setVisible(false)
        await waitUntil { earlyClock.pending == 0 }
        earlyClock.advance(60) // t = 90 s, 40 s left
        early.setVisible(true)
        await waitUntil { earlyClock.pending == 1 }
        XCTAssertEqual(early.lastDelay ?? 0, 40, accuracy: 0.001, "never under the 40 s left")

        let (late, _, lateClock) = await failFirstTimerRun(APIError.server(status: 503, retryAfterSeconds: 100), random: 0.999_999)
        late.setForeground(false)
        await waitUntil { lateClock.pending == 0 }
        lateClock.advance(60) // t = 90 s, 40 s left
        late.setForeground(true)
        await waitUntil { lateClock.pending == 1 }
        XCTAssertGreaterThanOrEqual(late.lastDelay ?? 0, 40)
        XCTAssertLessThanOrEqual(late.lastDelay ?? 0, 40 + 100 * 0.2 + 0.001, "at most +20 % of the server's wait")
    }

    /// Opt-2: a failure without a wait (here a pull-to-refresh that gets a
    /// 500), or with a shorter one, inside a running wait never shortens it:
    /// neither the timer nor a visible run comes sooner.
    func testAFailureWithoutAWaitInsideTheWaitKeepsIt() async {
        let (poll, probe, clock) = await failFirstTimerRun(APIError.rateLimited(retryAfterSeconds: 120, message: "x"))
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 150, accuracy: 0.001)

        clock.advance(10) // t = 40 s
        probe.failure = APIError.server(status: 500)
        await poll.refreshNow()
        XCTAssertEqual(probe.triggers, [.timer, .manual])
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 150, accuracy: 0.001, "the 429's wait is kept")
        XCTAssertNil(poll.retryAfter)
        await waitUntil { clock.pending == 1 }
        XCTAssertEqual(poll.lastDelay ?? 0, 122, accuracy: 0.001,
                       "not the 60 s backoff: the 110 s left, + 10 % of the 120 s wait as jitter")

        clock.advance(10) // t = 50 s
        probe.failure = APIError.server(status: 503, retryAfterSeconds: 5)
        await poll.refreshNow()
        XCTAssertEqual(poll.serverWaitEnds ?? 0, 150, accuracy: 0.001, "a shorter 503 wait never replaces the longer one")

        poll.setVisible(false)
        await waitUntil { clock.pending == 0 }
        clock.advance(10) // t = 60 s
        poll.setVisible(true)
        await waitUntil { clock.pending == 1 }
        await settle()
        XCTAssertEqual(probe.triggers.count, 3, "no visible run inside the kept wait")
        XCTAssertEqual(poll.lastDelay ?? 0, 102, accuracy: 0.001, "the 90 s left, + 10 % of the 120 s wait")
    }

    func testPullToRefreshIsNotHeldBackByTheServerWait() async {
        let (poll, probe, _) = await failFirstTimerRun(APIError.server(status: 503, retryAfterSeconds: 90))
        await poll.refreshNow()
        XCTAssertEqual(probe.triggers, [.timer, .manual], "the person's own pull-to-refresh runs (unchanged)")
    }

    // MARK: Session change

    func testIdentityChangeStopsForGood() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let generation = GenerationBox(7)
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true, identity: { generation.value }) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        generation.value = 8 // signed out / another account
        clock.advance(30)
        await waitUntil { poll.isStopped }
        XCTAssertTrue(probe.triggers.isEmpty, "never runs under the new identity")
        poll.setVisible(false)
        poll.setVisible(true)
        await poll.refreshNow()
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty)
        XCTAssertFalse(poll.isScheduled)
    }

    func testSessionChangedErrorStops() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.sessionChanged
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await poll.refreshNow()
        XCTAssertTrue(poll.isStopped)
        XCTAssertFalse(poll.isScheduled)
    }

    // MARK: Interval change (realtime safety net)

    func testSetIntervalReArmsTheArmedTimerWithTheNewInterval() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        poll.setInterval(120)
        XCTAssertEqual(poll.interval, 120)
        XCTAssertEqual(poll.lastDelay, 120)
        await waitUntil { clock.pending == 1 }
        clock.advance(30)
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty, "the old 30 s timer was replaced, not kept")
        XCTAssertEqual(clock.pending, 1)

        clock.advance(90.1)
        await waitUntil { probe.triggers.count == 1 }
        XCTAssertEqual(probe.triggers, [.timer], "changing the interval never runs anything by itself")
        await waitUntil { clock.pending == 1 }
        XCTAssertEqual(poll.lastDelay, 120, "re-armed at the new interval after the run")
    }

    func testSetIntervalToTheSameValueKeepsTheArmedTimer() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        let armed = clock.requested.count

        poll.setInterval(30)
        poll.setInterval(0)
        poll.setInterval(-5)
        await settle()
        XCTAssertEqual(clock.requested.count, armed, "no re-arm: the jittered schedule is untouched")
        XCTAssertEqual(poll.interval, 30)
        XCTAssertTrue(probe.triggers.isEmpty)
    }

    func testSetIntervalBackToThirtySecondsTakesEffectAtOnce() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        poll.setInterval(120)
        clock.advance(60)
        await settle()

        poll.setInterval(30) // the stream dropped
        XCTAssertEqual(poll.lastDelay, 30)
        await waitUntil { clock.pending == 1 }
        clock.advance(30.1)
        await waitUntil { probe.triggers == [.timer] }
    }

    func testSetIntervalWhileHiddenOrBackgroundedArmsNothing() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }

        poll.setVisible(false)
        await waitUntil { clock.pending == 0 }
        poll.setInterval(120)
        await settle()
        XCTAssertEqual(clock.pending, 0, "a hidden screen still has no timer")
        poll.setVisible(true)
        await waitUntil { probe.triggers == [.visible] }
        await waitUntil { poll.isScheduled }
        XCTAssertEqual(poll.lastDelay, 120)

        poll.setForeground(false)
        await waitUntil { clock.pending == 0 }
        poll.setInterval(30)
        await settle()
        XCTAssertEqual(clock.pending, 0, "a backgrounded app still has no timer")
        XCTAssertEqual(probe.triggers, [.visible])
    }

    func testSetIntervalDuringARunDoesNotStartAnotherAndAppliesAfterIt() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        let gate = Latch()
        probe.gate = gate
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        clock.advance(30)
        await waitUntil { probe.running == 1 }

        poll.setInterval(120)
        await settle()
        XCTAssertEqual(clock.pending, 0, "no timer while a run is in flight")
        XCTAssertEqual(probe.triggers, [.timer])

        await gate.open()
        await waitUntil { clock.pending == 1 }
        XCTAssertEqual(poll.lastDelay, 120)
        XCTAssertEqual(probe.maxConcurrent, 1)
    }

    func testSetIntervalKeepsBackoffRelativeToTheNewInterval() async {
        let clock = VirtualClock()
        let probe = PollProbe()
        probe.failure = APIError.server(status: 503)
        let poll = makeScheduler(clock: clock)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { clock.pending == 1 }
        clock.advance(30)
        await waitUntil { poll.failures == 1 && clock.pending == 1 }
        XCTAssertEqual(poll.lastDelay, 60)

        poll.setInterval(120)
        XCTAssertEqual(poll.lastDelay, 240, "still backed off (×2), from the new interval")
        poll.setInterval(30)
        XCTAssertEqual(poll.lastDelay, 60)
    }

    func testManualTriggerIsNotBackground() {
        XCTAssertFalse(PollTrigger.manual.isBackground)
        XCTAssertTrue(PollTrigger.timer.isBackground)
    }
}

/// The scheduler's jitter factor, changeable mid-test (read and written on
/// the main actor only, like the scheduler itself).
private final class RandomBox {
    var value: Double
    init(_ value: Double) { self.value = value }
}

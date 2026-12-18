import Combine
import XCTest
@testable import Crewflow

/// Step 9: the Staff reconcile (`StaffRootView`) polls every 120 s while the
/// realtime stream is connected and every 30 s otherwise. With
/// `REALTIME_ENABLED=false` the stream answers 204 (`.disabled`), so the
/// reconcile must stay exactly at today's 30 s. The glue below is the same
/// one-liner `StaffRootView` uses (`onReceive(realtime.$status)` →
/// `setInterval(pollInterval(for:))`).
///
/// Written, not run (no macOS here): never compiled or executed. CI only.
@MainActor
final class StaffReconcileIntervalTests: XCTestCase {
    private var subscriptions = Set<AnyCancellable>()

    override func tearDown() async throws {
        subscriptions.removeAll()
        try await super.tearDown()
    }

    func testOnlyAConnectedStreamSlowsTheReconcile() {
        XCTAssertEqual(StaffRootView.reconcileInterval, 30, "today's interval is unchanged")
        XCTAssertEqual(StaffRootView.realtimeFallbackInterval, 120)
        XCTAssertEqual(StaffRootView.pollInterval(for: .connected), 120)
        for status: RealtimeClient.Status in [.idle, .connecting, .waiting, .disabled, .stopped] {
            XCTAssertEqual(StaffRootView.pollInterval(for: status), 30, "\(status) keeps 30 s")
        }
    }

    private func makeRealtime(_ transport: FakeRealtimeTransport, clock: VirtualClock) -> RealtimeClient {
        var configuration = RealtimeClient.Configuration()
        configuration.coalesce = 0
        return RealtimeClient(
            transport: transport,
            configuration: configuration,
            sleeper: clock.sleeper,
            now: { clock.now },
            random: { 0.5 }
        )
    }

    private func bind(_ realtime: RealtimeClient, to poll: PollScheduler) {
        realtime.$status
            .sink { status in poll.setInterval(StaffRootView.pollInterval(for: status)) }
            .store(in: &subscriptions)
    }

    private func startRealtime(_ realtime: RealtimeClient) async {
        await realtime.start(
            foreground: true,
            identity: nil,
            userId: RealtimeFixtures.userId,
            onEvents: { _ in },
            onReconnect: {}
        )
    }

    func testDisabledRealtimeKeepsTodaysThirtySeconds() async {
        let pollClock = VirtualClock()
        let streamClock = VirtualClock()
        let probe = PollProbe()
        let poll = PollScheduler(interval: StaffRootView.reconcileInterval, refreshOnResume: false, random: { 0.5 }, sleeper: pollClock.sleeper)
        let realtime = makeRealtime(FakeRealtimeTransport([.status(204)]), clock: streamClock)
        bind(realtime, to: poll)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { pollClock.pending == 1 }
        let armed = pollClock.requested.count

        await startRealtime(realtime)
        await waitUntil { realtime.status == .disabled }
        await settle()
        XCTAssertEqual(poll.interval, 30)
        XCTAssertEqual(pollClock.requested.count, armed, "the timer was never re-armed: exactly today's schedule")

        pollClock.advance(30)
        await waitUntil { probe.triggers == [.timer] }
        await waitUntil { pollClock.pending == 1 }
        XCTAssertEqual(poll.lastDelay, 30)
    }

    func testConnectedStreamSlowsToTwoMinutesAndADropRestoresThirtySeconds() async {
        let pollClock = VirtualClock()
        let streamClock = VirtualClock()
        let probe = PollProbe()
        let stream = FakeEventStream()
        let poll = PollScheduler(interval: StaffRootView.reconcileInterval, refreshOnResume: false, random: { 0.5 }, sleeper: pollClock.sleeper)
        let realtime = makeRealtime(FakeRealtimeTransport([.stream(stream), .failure(.offline)]), clock: streamClock)
        bind(realtime, to: poll)
        await poll.start(foreground: true) { try await probe.run($0) }
        await waitUntil { pollClock.pending == 1 }

        await startRealtime(realtime)
        await waitUntil { realtime.status == .connected }
        await waitUntil { poll.interval == 120 }
        XCTAssertEqual(poll.lastDelay, 120)
        pollClock.advance(60)
        await settle()
        XCTAssertTrue(probe.triggers.isEmpty, "no 30 s poll while the stream is live")

        stream.finish()
        await waitUntil { realtime.status == .waiting }
        await waitUntil { poll.interval == 30 }
        XCTAssertEqual(poll.lastDelay, 30)
        XCTAssertTrue(probe.triggers.isEmpty, "the drop itself does not poll; the realtime reconnect reconciles")
        pollClock.advance(30.1)
        await waitUntil { probe.triggers == [.timer] }
        XCTAssertEqual(probe.maxConcurrent, 1)
    }

    func testIdentityChangeStillStopsTheSlowedPoll() async {
        let pollClock = VirtualClock()
        let probe = PollProbe()
        let generation = GenerationBox(3)
        let poll = PollScheduler(interval: StaffRootView.reconcileInterval, refreshOnResume: false, random: { 0.5 }, sleeper: pollClock.sleeper)
        await poll.start(foreground: true, identity: { generation.value }) { try await probe.run($0) }
        await waitUntil { pollClock.pending == 1 }
        let armed = pollClock.requested.count
        poll.setInterval(StaffRootView.pollInterval(for: .connected))
        // The re-armed timer task sleeps asynchronously: wait until its 120 s sleep is registered before moving the clock.
        await waitUntil { pollClock.requested.count == armed + 1 && pollClock.pending == 1 }
        XCTAssertEqual(pollClock.requested.last, 120)

        generation.value = 4 // signed out / another account
        pollClock.advance(120)
        await waitUntil { poll.isStopped }
        XCTAssertTrue(probe.triggers.isEmpty, "never runs under the new identity")
        poll.setInterval(30)
        await settle()
        XCTAssertFalse(poll.isScheduled, "a stopped poll is never re-armed by an interval change")
    }
}

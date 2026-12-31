import XCTest
@testable import Crewflow

/// Phase C1b realtime client against a scripted transport and a virtual
/// clock: 204/404 disable, 401/403 stop, 429 waits Retry-After, watchdog
/// reconnect, sustained-connection backoff reset, background close, dedupe,
/// recipient check, event → refresh maps, reconnect reconcile, identity stop.
/// Plus the SSE parser and the `APIClient` stream opener.
///
/// Written, not run (no macOS here): never compiled or executed.
@MainActor
final class RealtimeClientTests: XCTestCase {
    private var clock: VirtualClock!
    private var events: Recorder!
    private var reconciles = 0

    override func setUp() async throws {
        try await super.setUp()
        URLProtocolStub.server.reset()
        clock = VirtualClock()
        events = Recorder()
        reconciles = 0
    }

    /// The wall clock R2 reads token expiries against (fixed; the virtual clock drives time).
    private static let wall = Date(timeIntervalSince1970: 1_800_000_000)

    private func makeRealtime(_ transport: FakeRealtimeTransport, random: Double = 0.5) -> RealtimeClient {
        var configuration = RealtimeClient.Configuration()
        configuration.coalesce = 0
        let clock = self.clock!
        return RealtimeClient(
            transport: transport,
            configuration: configuration,
            sleeper: clock.sleeper,
            now: { clock.now },
            random: { random },
            wallNow: { Self.wall.addingTimeInterval(clock.now) }
        )
    }

    /// A 15-minute access token issued at the start of the virtual clock.
    private static func expiry(remaining: TimeInterval = 900, lifetime: TimeInterval = 900) -> AccessTokenExpiry {
        AccessTokenExpiry(expiresAt: wall.addingTimeInterval(remaining), lifetime: lifetime)
    }

    /// Keeps `stream` alive with keepalives while the virtual clock moves `seconds` forward.
    private func advanceKeepingAlive(_ stream: FakeEventStream, _ seconds: TimeInterval) async {
        var left = seconds
        while left > 0 {
            let step = min(20, left)
            stream.keepalive()
            await settle()
            clock.advance(step)
            await settle()
            left -= step
        }
    }

    private func start(_ client: RealtimeClient, identity: GenerationBox? = nil, userId: String? = RealtimeFixtures.userId) async {
        let events = self.events!
        var identityClosure: (@MainActor () async -> UInt64)?
        if let identity {
            identityClosure = { identity.value }
        }
        await client.start(
            foreground: true,
            identity: identityClosure,
            userId: userId,
            onEvents: { types in
                for type in types.sorted() { events.add(type) }
            },
            onReconnect: { [weak self] in self?.reconciles += 1 }
        )
    }

    // MARK: Disabled / stopped

    func testNoContentMeansDisabledUntilTheNextSession() async {
        let transport = FakeRealtimeTransport([.status(204)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .disabled }
        client.setForeground(false)
        client.setForeground(true)
        client.setVisible(false)
        client.setVisible(true)
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1, "a disabled gateway is never retried by this client")
        XCTAssertEqual(clock.pending, 0)
    }

    func testMissingRouteIsTreatedAsDisabled() async {
        let transport = FakeRealtimeTransport([.status(404)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .disabled }
        XCTAssertEqual(transport.opens, 1)
    }

    func testForbiddenStops() async {
        let transport = FakeRealtimeTransport([.status(403)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .stopped }
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1)
    }

    func testUnauthorizedAfterTheRefreshPathStops() async {
        // The APIClient already tried its one shared refresh; a rejected one
        // ended the session and surfaces as `.unauthorized`.
        let transport = FakeRealtimeTransport([.failure(.unauthorized(message: APIMessages.sessionExpired))])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .stopped }
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1, "never a reconnect loop on an ended session")
    }

    // MARK: 429 and backoff

    func testRateLimitWaitsRetryAfter() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.status(429, retryAfter: "7"), .stream(stream)])
        let client = makeRealtime(transport, random: 0)
        await start(client)
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay, 7)
        clock.advance(6.9)
        await settle()
        XCTAssertEqual(transport.opens, 1, "not before Retry-After")
        clock.advance(0.2)
        await waitUntil { client.status == .connected }
        XCTAssertEqual(transport.opens, 2)
    }

    func testRateLimitWithoutHeaderWaitsThirtySeconds() async {
        let transport = FakeRealtimeTransport([.status(429)])
        let client = makeRealtime(transport, random: 0)
        await start(client)
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay, 30)
    }

    func testFailuresBackOffWithJitterAndCap() async {
        let transport = FakeRealtimeTransport(Array(repeating: .failure(.offline), count: 8))
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        var delays: [TimeInterval] = []
        for attempt in 1...7 {
            await waitUntil { client.status == .waiting && transport.opens == attempt && self.clock.pending == 1 }
            delays.append(client.lastDelay ?? 0)
            clock.advance(client.lastDelay ?? 0)
        }
        // 0.75 × (1, 2, 4, 8, 16, 30, 30): ×2 steps, 50–100 % jitter, 30 s cap.
        XCTAssertEqual(delays, [0.75, 1.5, 3, 6, 12, 22.5, 22.5])
    }

    // MARK: Watchdog and sustained connections

    func testWatchdogReconnectsAfterTwoMissedKeepalives() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first), .stream(second)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 1 }

        clock.advance(20)
        first.keepalive()
        await settle()
        clock.advance(30) // 50 s since connect, 30 s since the keepalive
        await waitUntil { self.clock.requested.count == 2 && self.clock.pending == 1 }
        XCTAssertEqual(transport.opens, 1, "a keepalive keeps the stream")
        XCTAssertFalse(first.isTerminated)

        clock.advance(20) // 50 s of silence
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertTrue(first.isTerminated, "the silent stream was dropped")
        clock.advance(client.lastDelay ?? 0)
        await waitUntil { client.status == .connected && transport.opens == 2 }
    }

    func testBackoffResetsOnlyAfterASustainedConnection() async {
        let short = FakeEventStream()
        let long = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(short), .stream(long), .failure(.offline)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected }
        short.finish()
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertEqual(client.attempt, 1)
        clock.advance(client.lastDelay ?? 0)
        await waitUntil { client.status == .connected && transport.opens == 2 }

        for _ in 0..<3 {
            clock.advance(25)
            long.keepalive()
            await settle()
        }
        long.finish()
        await waitUntil { client.status == .waiting && transport.opens == 2 }
        XCTAssertEqual(client.attempt, 1, "75 s up: the backoff started over")
        XCTAssertEqual(client.lastDelay, 5, "a first retry after the server ended the stream: 0.5 × 10 s (R3)")
    }

    // MARK: Lifecycle

    func testBackgroundClosesTheStreamAndResumeReconnects() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first), .stream(second)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .connected }

        client.setForeground(false)
        await waitUntil { first.isTerminated }
        XCTAssertEqual(client.status, .idle)
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1, "no connection while in the background")

        client.setForeground(true)
        await waitUntil { client.status == .connected && transport.opens == 2 }
        XCTAssertEqual(reconciles, 0, "the shell reconciles on resume itself")
    }

    func testReconnectAfterADropReconciles() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first), .stream(second)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .connected }
        XCTAssertEqual(reconciles, 0, "the first connect follows the shell's own load")
        first.finish()
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        clock.advance(client.lastDelay ?? 0)
        await waitUntil { transport.opens == 2 && client.status == .connected }
        // R3: the reconcile waits 0–2 s of jitter (random 0.5 → 1 s).
        await waitUntil { self.clock.pending == 2 }
        XCTAssertEqual(reconciles, 0)
        clock.advance(1.01)
        await waitUntil { self.reconciles == 1 }
        XCTAssertEqual(reconciles, 1, "events missed while down are reconciled from the API")
    }

    // MARK: R3 client follow-up: spread the first retry, honour 503 Retry-After

    func testFirstRetryAfterAServerEndIsFullJitterOverTenSeconds() async {
        for (random, expected) in [(0.0, 0.0), (0.3, 3.0), (0.999, 9.99)] {
            let stream = FakeEventStream()
            let transport = FakeRealtimeTransport([.stream(stream)])
            let client = makeRealtime(transport, random: random)
            await start(client)
            await waitUntil { client.status == .connected }
            stream.finish() // a clean end of stream
            await waitUntil { client.status == .waiting }
            XCTAssertEqual(client.lastDelay ?? -1, expected, accuracy: 1e-9)
            XCTAssertLessThan(client.lastDelay ?? 99, 10, "the window is [0, 10 s)")
            client.stop()
        }
    }

    func testA5xxFirstRetryIsFullJitterThenTheBackoffGrows() async {
        let transport = FakeRealtimeTransport([.status(502), .status(500)])
        let client = makeRealtime(transport, random: 0.3)
        await start(client)
        await waitUntil { client.status == .waiting && transport.opens == 1 && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay ?? -1, 3, accuracy: 1e-9, "0.3 × 10 s, not 0.5–1 s")
        clock.advance(3)
        await waitUntil { client.status == .waiting && transport.opens == 2 && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay ?? -1, 2 * 0.65, accuracy: 1e-9, "the second retry keeps the existing 1–2 s step")
    }

    func testANetworkFailureKeepsTheShortFirstRetry() async {
        let transport = FakeRealtimeTransport([.failure(.offline)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .waiting }
        XCTAssertEqual(client.lastDelay, 0.75)
    }

    // MARK: R2 item 6: a reset of an open stream gets the 0–10 s first retry

    func testAResetOfAnOpenStreamIsFullJitterOverTenSeconds() async {
        for (random, expected) in [(0.0, 0.0), (0.3, 3.0), (0.999, 9.99)] {
            let stream = FakeEventStream()
            let transport = FakeRealtimeTransport([.stream(stream)])
            let client = makeRealtime(transport, random: random)
            await start(client)
            await waitUntil { client.status == .connected }
            stream.reset() // the transport fails mid-stream
            await waitUntil { client.status == .waiting }
            XCTAssertEqual(client.lastDelay ?? -1, expected, accuracy: 1e-9, "a fleet event: 0–10 s, not 0.5–1 s")
            XCTAssertLessThan(client.lastDelay ?? 99, 10, "the window is [0, 10 s)")
            client.stop()
        }
    }

    func testAResetAfterASustainedConnectionIsSpreadToo() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.status(502), .stream(stream)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .waiting && transport.opens == 1 && self.clock.pending == 1 }
        clock.advance(client.lastDelay ?? 0) // 502: 0.5 × 10 s
        await waitUntil { client.status == .connected && transport.opens == 2 }
        XCTAssertEqual(client.attempt, 1)
        await advanceKeepingAlive(stream, 65) // held ≥ 60 s: the backoff starts over
        stream.reset()
        await waitUntil { client.status == .waiting && transport.opens == 2 }
        XCTAssertEqual(client.attempt, 1)
        XCTAssertEqual(client.lastDelay ?? -1, 5, accuracy: 1e-9, "0.5 × 10 s, not the 1–2 s second step")
    }

    func testOnlyTheFirstRetryAfterAResetIsSpread() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(stream), .failure(.offline)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected }
        stream.reset()
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay ?? -1, 5, accuracy: 1e-9)
        clock.advance(5)
        await waitUntil { client.status == .waiting && transport.opens == 2 && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay ?? -1, 2 * 0.75, accuracy: 1e-9, "the reconnect failed: the backoff continues")
    }

    func testTheWatchdogDropIsNotAReset() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(stream)])
        let client = makeRealtime(transport, random: 0.999)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 1 }
        clock.advance(50) // 2 × keepalive of silence
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertTrue(stream.isTerminated, "the silent stream was dropped")
        XCTAssertGreaterThanOrEqual(client.lastDelay ?? -1, 0.5)
        XCTAssertLessThanOrEqual(client.lastDelay ?? 99, 1, "this client's own link: 0.5–1 s, even at random → 1")
    }

    func testA503HonoursRetryAfterPlusUpToTwentyPercent() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.status(503, retryAfter: "5"), .stream(stream)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        XCTAssertEqual(client.lastDelay ?? -1, 5.5, accuracy: 1e-9, "5 s + 0.5 × 20 %")
        clock.advance(5.4)
        await settle()
        XCTAssertEqual(transport.opens, 1, "not before Retry-After")
        clock.advance(0.2)
        await waitUntil { client.status == .connected && transport.opens == 2 }
    }

    func testThe503WaitStaysWithinRetryAfterAndTwentyPercentMore() async {
        for (random, expected) in [(0.0, 5.0), (0.999, 5.999)] {
            let transport = FakeRealtimeTransport([.status(503, retryAfter: "5")])
            let client = makeRealtime(transport, random: random)
            await start(client)
            await waitUntil { client.status == .waiting }
            XCTAssertEqual(client.lastDelay ?? -1, expected, accuracy: 1e-9)
            client.stop()
        }
    }

    func testRetryAfterIsClampedToOneSecondAndFiveMinutes() async {
        for (header, expected) in [("0", 1.0), ("86400", 300.0)] {
            let transport = FakeRealtimeTransport([.status(503, retryAfter: header)])
            let client = makeRealtime(transport, random: 0)
            await start(client)
            await waitUntil { client.status == .waiting }
            XCTAssertEqual(client.lastDelay, expected, "Retry-After \(header)")
            client.stop()
        }
    }

    func testA503WithoutRetryAfterIsAnOrdinary5xx() async {
        let transport = FakeRealtimeTransport([.status(503)])
        let client = makeRealtime(transport, random: 0.2)
        await start(client)
        await waitUntil { client.status == .waiting }
        XCTAssertEqual(client.lastDelay ?? -1, 2, accuracy: 1e-9, "0.2 × 10 s full jitter")
    }

    func testRepeated503sNeverWaitLessThanTheBackoffReached() async {
        let transport = FakeRealtimeTransport(Array(repeating: .status(503, retryAfter: "5"), count: 8))
        let client = makeRealtime(transport, random: 0.999)
        await start(client)
        var delays: [TimeInterval] = []
        for attempt in 1...7 {
            await waitUntil { client.status == .waiting && transport.opens == attempt && self.clock.pending == 1 }
            delays.append(client.lastDelay ?? 0)
            clock.advance(client.lastDelay ?? 0)
        }
        XCTAssertGreaterThan(delays.last ?? 0, 29, "a long outage still reaches the 30 s cap, not 5–6 s forever")
        XCTAssertTrue(delays.allSatisfy { $0 >= 5 }, "never shorter than Retry-After")
    }

    func testReconnectCommentIsAPlannedCloseNotAnError() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.failure(.offline), .failure(.offline), .stream(stream)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .waiting && transport.opens == 1 && self.clock.pending == 1 }
        clock.advance(0.75)
        await waitUntil { client.status == .waiting && transport.opens == 2 && self.clock.pending == 1 }
        clock.advance(1.5)
        await waitUntil { client.status == .connected && transport.opens == 3 }
        stream.send(": connected")
        stream.send("")
        await advanceKeepingAlive(stream, 30) // held one keepalive
        stream.send(": reconnect")
        stream.send("")
        stream.finish()
        await waitUntil { client.status == .waiting }
        XCTAssertEqual(events.items, [], "a comment is never an event")
        XCTAssertNotEqual(client.status, .stopped, "never treated as an ended session")
        XCTAssertEqual(client.attempt, 1, "a planned close does not grow the backoff")
        XCTAssertEqual(client.lastDelay ?? -1, 5, accuracy: 1e-9, "a first retry over 0–10 s, not the grown 2–4 s step")
    }

    func testReconnectCommentOnAStreamThatDidNotHoldStillBacksOff() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.failure(.offline), .stream(stream)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        clock.advance(0.75)
        await waitUntil { client.status == .connected && transport.opens == 2 }
        stream.send(": reconnect")
        stream.send("")
        stream.finish()
        await waitUntil { client.status == .waiting }
        XCTAssertEqual(client.attempt, 2, "a `: reconnect` at once on every stream cannot hold the backoff down")
    }

    func testReconcileAfterAReconnectIsJittered() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first), .stream(second)])
        let client = makeRealtime(transport, random: 0.75)
        await start(client)
        await waitUntil { client.status == .connected }
        first.finish()
        await waitUntil { client.status == .waiting && self.clock.pending == 1 }
        clock.advance(client.lastDelay ?? 0)
        await waitUntil { transport.opens == 2 && client.status == .connected && self.clock.pending == 2 }
        clock.advance(1.4) // 0.75 × 2 s = 1.5 s
        await settle()
        XCTAssertEqual(reconciles, 0, "not before the jitter")
        clock.advance(0.2)
        await waitUntil { self.reconciles == 1 }
    }

    // MARK: R2 make-before-break

    func testHandoverRefreshesThenOpensTheNewStreamBeforeClosingTheOld() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .stream(second, expiry: Self.expiry(remaining: 1800))])
        let client = makeRealtime(transport, random: 0.5) // lead 90 s → the handover at 810 s
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        XCTAssertTrue(clock.requested.contains(810), "60–120 s before exp (random 0.5 → 90 s)")

        await advanceKeepingAlive(first, 800)
        XCTAssertEqual(transport.refreshes, 0, "nothing before the jittered moment")
        await advanceKeepingAlive(first, 10)
        await waitUntil { transport.opens == 2 && client.openStreams == 2 }
        XCTAssertEqual(transport.refreshes, 1, "the existing single-flight refresh, once, before the new stream")
        XCTAssertFalse(first.isTerminated, "make before break: the old stream stays until the new one is live")

        second.send(": connected")
        second.send("")
        await waitUntil { first.isTerminated && client.openStreams == 1 }
        XCTAssertEqual(client.handovers, 1)
        XCTAssertEqual(client.maxOpenStreams, 2, "never more than two of this client's streams (the per-user cap is 3)")
        XCTAssertEqual(client.status, .connected)
        await waitUntil { self.clock.pending >= 2 }
        clock.advance(2.5)
        await settle()
        XCTAssertEqual(reconciles, 0, "no gap: the old stream was live until the new one was")
        // The new stream arms its own next handover (remaining capped at the 900 s lifetime, minus the 90 s lead).
        await waitUntil { self.clock.requested.filter { $0 == 810 }.count == 2 }

        // Events now come from the new stream.
        second.event(RealtimeFixtures.envelope(type: "offer.sent"), id: "h1", type: "offer.sent")
        await waitUntil { self.events.items == ["offer.sent"] }
    }

    func testHandoverRefusedByTheCapKeepsTheCurrentStream() async {
        let first = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .status(429, retryAfter: "30")])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 820)
        await waitUntil { transport.opens == 2 }
        await settle()
        XCTAssertFalse(first.isTerminated, "a refused second stream leaves the first as it is")
        XCTAssertEqual(client.openStreams, 1)
        XCTAssertEqual(client.status, .connected)
        await advanceKeepingAlive(first, 60)
        XCTAssertEqual(transport.opens, 2, "no handover retry loop")
    }

    func testRejectedRefreshAheadEndsSignedOut() async {
        let first = FakeEventStream()
        let transport = FakeRealtimeTransport(
            [.stream(first, expiry: Self.expiry())],
            refreshResults: [.unauthorized(message: APIMessages.sessionExpired)]
        )
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 820)
        await waitUntil { client.status == .stopped }
        XCTAssertEqual(transport.opens, 1, "no new stream for an ended session")
        await waitUntil { first.isTerminated }
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1, "signed out stays signed out")
    }

    func testRefreshAheadFailingOnTheNetworkKeepsTheStream() async {
        let first = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry())], refreshResults: [.offline])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 820)
        await waitUntil { transport.refreshes == 1 }
        await settle()
        XCTAssertEqual(transport.opens, 1)
        XCTAssertFalse(first.isTerminated, "the server still closes it at exp; the ordinary reconnect follows")
        XCTAssertEqual(client.status, .connected)
    }

    func testANewStreamThatNeverSpeaksIsGivenUpAndTheOldOneKept() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .stream(second)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 810)
        await waitUntil { transport.opens == 2 }
        await advanceKeepingAlive(first, 30) // one keepalive interval with no first line
        await waitUntil { second.isTerminated }
        XCTAssertFalse(first.isTerminated)
        XCTAssertEqual(client.openStreams, 1)
        XCTAssertEqual(client.handovers, 0)
    }

    func testNoHandoverWhenTheTokenIsAlreadyTooCloseToExpiry() async {
        let first = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry(remaining: 100))])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 1 }
        await advanceKeepingAlive(first, 200)
        XCTAssertEqual(transport.refreshes, 0, "the server's close at exp and the ordinary reconnect take over")
    }

    func testAClockAheadRefreshesAtMostOncePerHalfLifetime() async {
        // A device clock 10 min ahead: every fresh token looks 300 s from expiry.
        let streams = (0..<3).map { _ in FakeEventStream() }
        let transport = FakeRealtimeTransport([
            .stream(streams[0], expiry: Self.expiry(remaining: 300)), // opened at 0 s
            .stream(streams[1], expiry: Self.expiry(remaining: 510)), // opened at 210 s: again 300 s left
            .stream(streams[2]),
        ])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected }
        // First handover at 300 − 90 = 210 s.
        await advanceKeepingAlive(streams[0], 210)
        await waitUntil { transport.opens == 2 }
        streams[1].send(": connected")
        streams[1].send("")
        await waitUntil { client.handovers == 1 }
        // The next stream again looks 300 s from expiry, but the next refresh waits half a lifetime (450 s) after the last.
        await advanceKeepingAlive(streams[1], 440)
        XCTAssertEqual(transport.refreshes, 1, "never sooner than half a token lifetime after the last refresh-ahead")
        await advanceKeepingAlive(streams[1], 20)
        await waitUntil { transport.refreshes == 2 }
    }

    func testOldStreamEndingWhileTheNewOneIsSilentFinishesBoth() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let third = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .stream(second), .stream(third)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 810)
        await waitUntil { transport.opens == 2 && client.openStreams == 2 }
        first.finish() // the old stream ends before the new one said anything
        await waitUntil { client.status == .waiting && second.isTerminated }
        XCTAssertEqual(client.openStreams, 0)
        XCTAssertEqual(client.handovers, 0)
        second.send(": connected") // too late: never promoted
        second.send("")
        await settle()
        XCTAssertEqual(client.handovers, 0)
        XCTAssertLessThanOrEqual(client.maxOpenStreams, 2)
    }

    func testBackgroundDuringAHandoverClosesBothStreams() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .stream(second)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 810)
        await waitUntil { transport.opens == 2 && client.openStreams == 2 }
        client.setForeground(false)
        await waitUntil { first.isTerminated && second.isTerminated && client.openStreams == 0 }
        XCTAssertEqual(client.status, .idle)
    }

    func testAQuietOldStreamAtHandoverReconciles() async {
        let first = FakeEventStream()
        let second = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first, expiry: Self.expiry()), .stream(second)])
        let client = makeRealtime(transport, random: 0.5)
        await start(client)
        await waitUntil { client.status == .connected && self.clock.pending == 2 }
        await advanceKeepingAlive(first, 785) // the last keepalive at 780 s
        clock.advance(25) // the handover at 810 s finds the old stream silent for 30 s (> one keepalive); the watchdog is due at 830 s
        await waitUntil { transport.opens == 2 }
        second.send(": connected")
        second.send("")
        await waitUntil { first.isTerminated && client.handovers == 1 && self.clock.pending == 2 }
        clock.advance(2)
        await waitUntil { self.reconciles == 1 }
    }

    // MARK: Identity

    func testIdentityChangeStopsAndDropsEvents() async {
        let first = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(first), .stream(FakeEventStream())])
        let identity = GenerationBox(1)
        let client = makeRealtime(transport)
        await start(client, identity: identity)
        await waitUntil { client.status == .connected }

        identity.value = 2
        first.event(RealtimeFixtures.envelope(type: "offer.sent"), id: "e1", type: "offer.sent")
        await settle()
        XCTAssertTrue(events.items.isEmpty, "never delivered into another identity")
        await waitUntil { client.status == .stopped }
        first.finish()
        clock.advance(3600)
        await settle()
        XCTAssertEqual(transport.opens, 1)
    }

    // MARK: Events

    func testEventsAreDedupedCheckedAndOnlyTriggerRefreshes() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(stream)])
        let client = makeRealtime(transport)
        await start(client)
        await waitUntil { client.status == .connected }

        let eventId = "11111111-2222-4333-8444-555555555555"
        stream.event(RealtimeFixtures.envelope(eventId: eventId, type: "offer.sent"), id: eventId, type: "offer.sent")
        await waitUntil { self.events.items == ["offer.sent"] }

        // The same event again (at-least-once delivery), another person's
        // event, an unknown type and garbage: nothing more.
        stream.event(RealtimeFixtures.envelope(eventId: eventId, type: "offer.sent"), id: eventId, type: "offer.sent")
        stream.event(RealtimeFixtures.envelope(type: "offer.sent", targetUserId: RealtimeFixtures.otherUserId), id: "x", type: "offer.sent")
        stream.event(RealtimeFixtures.envelope(type: "navigation_layout.saved"), id: "y", type: "navigation_layout.saved")
        stream.send("data: {not json")
        stream.send("")
        await settle()
        XCTAssertEqual(events.items, ["offer.sent"])

        stream.event(RealtimeFixtures.envelope(type: "attendance.changed"), id: "z", type: "attendance.changed")
        await waitUntil { self.events.items == ["offer.sent", "attendance.changed"] }
    }

    func testWithoutAKnownUserNoEventIsApplied() async {
        let stream = FakeEventStream()
        let transport = FakeRealtimeTransport([.stream(stream)])
        let client = makeRealtime(transport)
        await start(client, userId: nil)
        await waitUntil { client.status == .connected }
        stream.event(RealtimeFixtures.envelope(type: "offer.sent"), id: "a", type: "offer.sent")
        await settle()
        XCTAssertEqual(events.items, [], "the recipient check never passes without a user")
    }

    func testEventTypesMapToTheStoresExistingRefreshes() {
        XCTAssertEqual(StaffRealtimeRefresh.refreshes(for: ["offer.sent", "offer.withdrawn"]), [.offers])
        XCTAssertEqual(StaffRealtimeRefresh.refreshes(for: ["shift.cancelled"]), [.offers])
        XCTAssertEqual(StaffRealtimeRefresh.refreshes(for: ["attendance.changed"]), [.attendance, .history])
        XCTAssertEqual(StaffRealtimeRefresh.refreshes(for: ["payroll.record_changed"]), [.history])
        XCTAssertEqual(StaffRealtimeRefresh.refreshes(for: ["notification.created"]), [.unreadCount])
        XCTAssertTrue(StaffRealtimeRefresh.refreshes(for: ["shift_request.created"]).isEmpty)

        XCTAssertTrue(VMRealtimeRefresh.needsRefresh(["offer.accepted"]))
        XCTAssertTrue(VMRealtimeRefresh.needsRefresh(["shift_request.approved"]))
        XCTAssertTrue(VMRealtimeRefresh.needsRefresh(["shift.updated"]))
        XCTAssertTrue(VMRealtimeRefresh.needsRefresh(["attendance.changed"]))
        XCTAssertFalse(VMRealtimeRefresh.needsRefresh(["notification.created", "payroll.record_changed"]))
    }

    func testStaffEventRefreshesOnlyWhatItNamesInTheBackground() async {
        let server = URLProtocolStub.server
        server.setHandler { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/notifications/unread-count") { return .json(200, #"{"count":3}"#) }
            return .json(200, #"{"data":[],"nextCursor":null}"#)
        }
        let store = makeStaffStore()
        await store.applyRealtime(StaffRealtimeRefresh.refreshes(for: ["notification.created"]))
        XCTAssertEqual(server.requests.map { $0.url?.path ?? "" }, ["/rest/v1/notifications/unread-count"])
        XCTAssertEqual(server.requests.first?.value(forHTTPHeaderField: "X-Crewflow-Background"), "1")
        XCTAssertEqual(store.unreadCount, 3)
    }

    // MARK: Wire format

    func testSSEParserHandlesCRLFCommentsAndMultiLineData() throws {
        var splitter = SSELineSplitter()
        var lines: [String] = []
        for byte in Array("id: 1\r\nevent: offer.sent\r\ndata: {\"a\":\ndata: 1}\r\n\r\n: keepalive\n\n".utf8) {
            if let line = try splitter.push(byte) { lines.append(line) }
        }
        XCTAssertEqual(lines, ["id: 1", "event: offer.sent", "data: {\"a\":", "data: 1}", "", ": keepalive", ""])

        var parser = SSEParser()
        let dispatched = lines.compactMap { parser.feed($0) }
        XCTAssertEqual(dispatched, [SSEEvent(type: "offer.sent", data: "{\"a\":\n1}", id: "1")], "a comment alone dispatches nothing")
    }

    func testOverlongLineIsRefused() {
        var splitter = SSELineSplitter(maxLineBytes: 8)
        XCTAssertThrowsError(try Array(repeating: UInt8(0x61), count: 9).forEach { _ = try splitter.push($0) })
    }

    func testEnvelopeValidation() {
        XCTAssertNotNil(RealtimeEnvelope.parse(RealtimeFixtures.envelope(type: "offer.sent")))
        XCTAssertNil(RealtimeEnvelope.parse(RealtimeFixtures.envelope(type: "offer.unknown")))
        XCTAssertNil(RealtimeEnvelope.parse(RealtimeFixtures.envelope(eventId: "not-a-uuid", type: "offer.sent")))
        XCTAssertNil(RealtimeEnvelope.parse(RealtimeFixtures.envelope(type: "offer.sent").replacingOccurrences(of: #""version":1"#, with: #""version":2"#)))
        XCTAssertNil(RealtimeEnvelope.parse(RealtimeFixtures.envelope(type: "offer.sent").replacingOccurrences(of: #""targetUserId":"\#(RealtimeFixtures.userId)""#, with: #""targetUserId":null"#)), "recipient-only events need a recipient")
        XCTAssertNil(RealtimeEnvelope.parse(""))
    }

    // MARK: APIClient stream opener

    func testStreamUsesTheExistingAuthAndIsBackgroundTraffic() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "ACCESS", refreshToken: "R")
        URLProtocolStub.server.setHandler { _ in .empty(204) }
        let opened = try await client.openEventStream("/realtime/stream")
        XCTAssertEqual(opened.status, 204)
        let request = try XCTUnwrap(URLProtocolStub.server.requests.first)
        XCTAssertEqual(request.url?.path, "/rest/v1/realtime/stream")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer ACCESS", "never a token in the URL")
        XCTAssertNil(request.url?.query)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Crewflow-Background"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Client-Platform"), "mobile")
    }

    func testStreamLinesKeepTheBlankLineThatEndsAnEvent() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "ACCESS", refreshToken: "R")
        URLProtocolStub.server.setHandler { _ in
            StubResponse(status: 200, headers: ["Content-Type": "text/event-stream"], body: Data(": keepalive\n\ndata: x\n\n".utf8))
        }
        let opened = try await client.openEventStream("/realtime/stream")
        XCTAssertEqual(opened.status, 200)
        var lines: [String] = []
        for try await line in opened.lines { lines.append(line) }
        XCTAssertEqual(lines, [": keepalive", "", "data: x", ""])
    }

    func testStreamRefreshesOnceOn401ThenRetries() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "OLD", refreshToken: "R")
        URLProtocolStub.server.setHandler { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/auth/refresh") { return .fixture("auth_refresh") }
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer OLD" {
                return .json(401, #"{"statusCode":401,"message":"Unauthorized"}"#)
            }
            return .empty(204)
        }
        let opened = try await client.openEventStream("/realtime/stream")
        XCTAssertEqual(opened.status, 204)
        XCTAssertEqual(URLProtocolStub.server.requests(to: "/auth/refresh").count, 1, "the existing single refresh path")
        XCTAssertEqual(URLProtocolStub.server.requests(to: "/realtime/stream").count, 2)
    }

    func testStreamRejectedRefreshEndsTheSession() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "OLD", refreshToken: "R")
        URLProtocolStub.server.setHandler { request in
            if (request.url?.path ?? "").hasSuffix("/auth/refresh") { return .json(401, #"{"statusCode":401,"message":"Unauthorized"}"#) }
            return .json(401, #"{"statusCode":401,"message":"Unauthorized"}"#)
        }
        do {
            _ = try await client.openEventStream("/realtime/stream")
            XCTFail("expected the session to end")
        } catch {
            XCTAssertEqual((error as? APIError)?.endsSession, true)
        }
        XCTAssertNil(tokens.accessToken(), "the usual expiry path wiped the session")
    }

    // MARK: R2 refresh ahead and token expiry

    private static func jwt(exp: TimeInterval, iat: TimeInterval?) -> String {
        func b64(_ text: String) -> String {
            Data(text.utf8).base64EncodedString()
                .replacingOccurrences(of: "=", with: "")
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
        }
        let payload = iat.map { #"{"sub":"u","exp":\#(Int(exp)),"iat":\#(Int($0))}"# } ?? #"{"sub":"u","exp":\#(Int(exp))}"#
        return b64(#"{"alg":"HS256","typ":"JWT"}"#) + "." + b64(payload) + ".sig"
    }

    func testAccessTokenExpiryReadsExpAndLifetime() {
        let expiry = AccessTokenExpiry.read(Self.jwt(exp: 2_000_000_900, iat: 2_000_000_000))
        XCTAssertEqual(expiry?.expiresAt, Date(timeIntervalSince1970: 2_000_000_900))
        XCTAssertEqual(expiry?.lifetime, 900)
        XCTAssertEqual(AccessTokenExpiry.read(Self.jwt(exp: 2_000_000_900, iat: nil))?.lifetime, 0)
        XCTAssertNil(AccessTokenExpiry.read("ACCESS"))
        XCTAssertNil(AccessTokenExpiry.read("a.b.c"))
        XCTAssertNil(AccessTokenExpiry.read(nil))
    }

    func testStreamCarriesTheExpiryOfTheTokenItWasOpenedWith() async throws {
        let (client, tokens) = makeClient()
        let token = Self.jwt(exp: 2_000_000_900, iat: 2_000_000_000)
        try tokens.store(accessToken: token, refreshToken: "R")
        URLProtocolStub.server.setHandler { _ in
            StubResponse(status: 200, headers: ["Content-Type": "text/event-stream"], body: Data(": connected\n\n".utf8))
        }
        let opened = try await client.openEventStream("/realtime/stream")
        XCTAssertEqual(opened.tokenExpiry?.expiresAt, Date(timeIntervalSince1970: 2_000_000_900))
        opened.close()
    }

    func testRefreshAheadUsesTheOneSharedRefresh() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "OLD", refreshToken: "R")
        URLProtocolStub.server.setHandler { request in
            if (request.url?.path ?? "").hasSuffix("/auth/refresh") { return .fixture("auth_refresh") }
            return .empty(204)
        }
        try await client.refreshAccessTokenAhead(unlessNewerThan: .distantPast)
        XCTAssertEqual(URLProtocolStub.server.requests(to: "/auth/refresh").count, 1, "the existing refresh, through SessionGate's single flight")
        XCTAssertEqual(tokens.accessToken(), "access-token-2")
    }

    func testRefreshAheadSkipsWhenTheStoredTokenIsAlreadyFresh() async throws {
        let (client, tokens) = makeClient()
        // The stored token (exp 2_000_000_900) was already rotated past the stream's (exp 2_000_000_000).
        try tokens.store(accessToken: Self.jwt(exp: 2_000_000_900, iat: 2_000_000_000), refreshToken: "R")
        URLProtocolStub.server.setHandler { _ in .empty(204) }
        try await client.refreshAccessTokenAhead(unlessNewerThan: Date(timeIntervalSince1970: 2_000_000_000))
        XCTAssertEqual(URLProtocolStub.server.requests(to: "/auth/refresh").count, 0)
    }

    func testRejectedRefreshAheadEndsTheSession() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "OLD", refreshToken: "R")
        URLProtocolStub.server.setHandler { _ in .json(401, #"{"statusCode":401,"message":"Unauthorized"}"#) }
        do {
            try await client.refreshAccessTokenAhead(unlessNewerThan: .distantPast)
            XCTFail("expected the session to end")
        } catch {
            XCTAssertEqual((error as? APIError)?.endsSession, true)
        }
        XCTAssertNil(tokens.accessToken(), "the usual expiry path wiped the session")
    }
}

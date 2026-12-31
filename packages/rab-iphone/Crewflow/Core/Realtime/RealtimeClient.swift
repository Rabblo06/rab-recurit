import Foundation

/// Opens one realtime stream. Production: `APIRealtimeTransport` (the
/// existing `APIClient`: same bearer token, same refresh-on-401, same
/// identity-generation fencing — no second auth stack). Tests: a fake.
protocol RealtimeTransport: Sendable {
    func open() async throws -> EventStreamResponse
    /// R2: refresh the access token ahead of its expiry through the existing
    /// single-flight refresh, unless the stored token already outlives the
    /// stream's (`streamTokenExpiresAt`: it was rotated meanwhile). Throws
    /// `.unauthorized` when the session ended (already signed out),
    /// `.sessionChanged`, or a transport error.
    func refreshAhead(streamTokenExpiresAt: Date) async throws
}

struct APIRealtimeTransport: RealtimeTransport {
    static let path = "/realtime/stream"
    let api: APIClient

    func open() async throws -> EventStreamResponse {
        try await api.openEventStream(Self.path)
    }

    func refreshAhead(streamTokenExpiresAt: Date) async throws {
        try await api.refreshAccessTokenAhead(unlessNewerThan: streamTokenExpiresAt)
    }
}

/// The Phase C1b foreground realtime client (`GET /rest/v1/realtime/stream`,
/// Server-Sent Events), the iOS counterpart of the web `realtime-client.ts`
/// and Flutter `RealtimeConnectionService`:
///
/// - Foreground and visible only: closed in the background, reconnected on
///   resume (the shells run their own resume reconcile).
/// - 204 (`REALTIME_ENABLED=false`, the default everywhere) or 404 (a server
///   without the route) = disabled: no reconnect for the life of this
///   client, i.e. until the next session/identity (each shell owns one).
/// - 401: the `APIClient` already tried ONE shared refresh; a rejected
///   refresh ended the session through the existing expiry path. 401/403
///   here = stop.
/// - 429: waits the server's `Retry-After` (default 30 s) plus jitter.
/// - 503 with `Retry-After` (R1 link down, R3 shutting down): waited like a
///   429 (+0–20 %), never shorter than the backoff already reached. Every
///   Retry-After is clamped to 1 s … 5 min.
/// - Any other failure or a dropped stream: jittered exponential backoff
///   (`baseBackoff` ×2 up to `maxBackoff`), reset only after a connection
///   that stayed up for `sustainedConnection`.
/// - R3 follow-up: when the SERVER ended things (a clean end of stream, a
///   `: reconnect` comment, any 5xx without Retry-After), the FIRST retry is
///   full jitter over 0–`firstRetrySpread` (10 s) instead of 0.5–1 s, so
///   phones dropped together by a deploy do not return together. R2 item 6:
///   a stream that opened and was then reset (an instance crash, an ingress
///   reload, the drain's fallback) gets the same 0–10 s first retry. A
///   request that fails before the stream opens, or a watchdog drop, keeps
///   the 0.5–1 s first retry. A `: reconnect` on a stream that held ≥ 5 s is
///   a planned close, not a failure: the backoff starts over.
/// - R2 make-before-break: the server closes a Bearer stream at the access
///   token's `exp` (within one 30 s heartbeat; unchanged). At a jittered
///   moment 60–120 s before that `exp` the client refreshes the token through
///   the existing single-flight refresh, opens a second stream, and closes
///   the first once the second has sent its first line (`: connected`, its
///   subscription is live). At most two streams of this client are ever open
///   at once (the per-user cap is 3). The refresh-ahead runs at most once per
///   half token lifetime. A refused second stream (429 cap, 5xx) leaves the
///   first as it is (the server still closes it at `exp`). A rejected
///   refresh ended the session (signed out); the client stops.
/// - Watchdog: no byte (event or `: keepalive` comment, every 25 s) for
///   2 × keepalive → the stream is dropped and reconnected.
/// - Events are deduplicated by `eventId` (last 200), checked against the
///   signed-in user, coalesced briefly, and only ever trigger the stores'
///   EXISTING refresh methods (`onEvents`): an event never writes data.
/// - After a reconnect that followed a failure or a drop, `onReconnect`
///   reconciles what may have been missed while down, after 0–2 s of jitter
///   (R3). A make-before-break handover reconciles only when the old stream
///   had been silent for at least one keepalive interval.
/// - The identity generation is re-checked before every connect and every
///   dispatch; a changed identity stops the client for good.
@MainActor
final class RealtimeClient: ObservableObject {
    enum Status: Equatable {
        case idle
        case connecting
        case connected
        case waiting
        case disabled
        case stopped
    }

    struct Configuration {
        var keepalive: TimeInterval = 25
        var baseBackoff: TimeInterval = 1
        var maxBackoff: TimeInterval = 30
        var sustainedConnection: TimeInterval = 60
        var defaultRetryAfter: TimeInterval = 30
        var coalesce: TimeInterval = 0.5
        /// R3: the first retry after a server-side end is uniform over [0, this).
        var firstRetrySpread: TimeInterval = 10
        /// R3: `onReconnect` runs after a uniform 0–this delay.
        var reconcileSpread: TimeInterval = 2
        /// A `: reconnect` resets the backoff only on a stream up this long
        /// (one keepalive): a server writing it on every short stream cannot
        /// hold the backoff down.
        var plannedCloseMinimumUptime: TimeInterval = 25
        /// Every Retry-After is clamped to this range.
        var minRetryAfter: TimeInterval = 1
        var maxRetryAfter: TimeInterval = 300
        /// R2: the handover starts this long before the token's `exp` (uniform).
        var handoverLeadMin: TimeInterval = 60
        var handoverLeadMax: TimeInterval = 120
        /// R2: no handover sooner than this after a stream opened (a token
        /// already this close to `exp`, or a skewed device clock: the
        /// server's close at `exp` and the ordinary reconnect take over).
        var minimumHandoverDelay: TimeInterval = 30
        /// R2: used when the token carries no `iat`.
        var defaultTokenLifetime: TimeInterval = 900

        var watchdog: TimeInterval { keepalive * 2 }

        init() {}
    }

    static let dedupeWindow = 200

    @Published private(set) var status: Status = .idle
    /// Consecutive failed / short-lived connections (drives the backoff).
    private(set) var attempt = 0
    /// The last wait before a reconnect (tests and diagnostics).
    private(set) var lastDelay: TimeInterval?
    /// Streams opened with 200 (tests and diagnostics).
    private(set) var connections = 0
    /// R2: streams of this client open right now, and the most ever (tests).
    private(set) var openStreams = 0
    private(set) var maxOpenStreams = 0
    /// R2: completed make-before-break handovers (tests and diagnostics).
    private(set) var handovers = 0

    private let transport: RealtimeTransport
    private let configuration: Configuration
    private let sleeper: PollSleeper
    private let now: () -> TimeInterval
    private let random: () -> Double
    private let wallNow: () -> Date
    private let connection = PollTimerHandle()
    private let dispatch = PollTimerHandle()
    private let reconcile = PollTimerHandle()
    /// R2: monotonic time of the last refresh-ahead attempt.
    private var lastHandoverAttempt: TimeInterval?

    private var started = false
    private var foreground = true
    private var visible = true
    private var disabled = false
    private var stopped = false
    private var identity: (@MainActor () async -> UInt64)?
    private var startIdentity: UInt64?
    private var userId: String?
    private var onEvents: (@MainActor (Set<String>) -> Void)?
    private var onReconnect: (@MainActor () -> Void)?
    /// A connect failed or a stream dropped since the last (re)connect in
    /// this foreground period: the next connect reconciles.
    private var needsReconcile = false
    private var seenOrder: [String] = []
    private var seen = Set<String>()
    private var pendingTypes = Set<String>()

    init(
        transport: RealtimeTransport,
        configuration: Configuration = Configuration(),
        sleeper: @escaping PollSleeper = PollClock.live,
        now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        random: @escaping () -> Double = { Double.random(in: 0..<1) },
        wallNow: @escaping () -> Date = { Date() }
    ) {
        self.transport = transport
        self.configuration = configuration
        self.sleeper = sleeper
        self.now = now
        self.random = random
        self.wallNow = wallNow
    }

    // MARK: - Lifecycle

    /// Connects (when foreground and visible). Later calls are ignored.
    func start(
        foreground: Bool,
        identity: (@MainActor () async -> UInt64)?,
        userId: String?,
        onEvents: @escaping @MainActor (Set<String>) -> Void,
        onReconnect: @escaping @MainActor () -> Void
    ) async {
        guard !started, !stopped else { return }
        started = true
        self.foreground = foreground
        self.identity = identity
        self.userId = userId
        self.onEvents = onEvents
        self.onReconnect = onReconnect
        if let identity { startIdentity = await identity() }
        connect()
    }

    /// From `scenePhase`: the stream is held only while the app is active.
    func setForeground(_ value: Bool) {
        guard foreground != value else { return }
        foreground = value
        if value {
            reopen()
        } else {
            disconnect()
        }
    }

    /// The owning shell is on screen.
    func setVisible(_ value: Bool) {
        guard visible != value else { return }
        visible = value
        if value {
            reopen()
        } else {
            disconnect()
        }
    }

    /// Stops for good (identity gone / owner gone).
    func stop() {
        stopped = true
        disconnect()
        status = .stopped
    }

    deinit {
        connection.set(nil)
        dispatch.set(nil)
        reconcile.set(nil)
    }

    // MARK: - Connection loop

    private var canConnect: Bool { started && !stopped && !disabled && foreground && visible }

    private func reopen() {
        guard canConnect else { return }
        // The shell reconciles on resume itself; the backoff starts over.
        attempt = 0
        needsReconcile = false
        connect()
    }

    private func disconnect() {
        connection.set(nil)
        dispatch.set(nil)
        reconcile.set(nil)
        pendingTypes = []
        if status != .disabled, status != .stopped { status = .idle }
    }

    private func connect() {
        connection.set(nil)
        guard canConnect else { return }
        let sleeper = self.sleeper
        connection.set(Task { @MainActor [weak self] in
            var delay: TimeInterval?
            while !Task.isCancelled {
                if let wait = delay {
                    do {
                        try await sleeper(wait)
                    } catch {
                        return
                    }
                    if Task.isCancelled { return }
                }
                // Strong only for one attempt: a sleeping loop never keeps
                // the client alive.
                guard let client = self else { return }
                guard let next = await client.cycle() else { return }
                delay = next
            }
        })
    }

    /// One connection attempt (and, on 200, the whole stream). Returns the
    /// wait before the next attempt, or nil to end the loop.
    private func cycle() async -> TimeInterval? {
        guard canConnect else { return nil }
        if await identityChanged() { return nil }
        status = .connecting
        let opened: EventStreamResponse
        do {
            opened = try await transport.open()
        } catch {
            guard !Task.isCancelled, canConnect else { return nil }
            return failed(error)
        }
        guard !Task.isCancelled, canConnect else {
            opened.close()
            return nil
        }
        if await identityChanged() {
            opened.close()
            return nil
        }
        switch opened.status {
        case 200:
            return await consume(opened)
        case 204, 404:
            opened.close()
            disabled = true
            status = .disabled
            return nil
        case 401, 403:
            opened.close()
            stopped = true
            status = .stopped
            return nil
        case 429:
            opened.close()
            let wait = retryAfter(opened.retryAfter)
            return waiting(wait + wait * random() * 0.2)
        case 503 where boundedRetryAfter(opened.retryAfter) != nil:
            // R1/R3: the server said how long to wait. Never shorter than the
            // backoff already reached, so a long outage still backs off.
            opened.close()
            let wait = boundedRetryAfter(opened.retryAfter) ?? configuration.defaultRetryAfter
            attempt += 1
            let floor = attempt > 1 ? backoffStep() : 0
            return waiting(max(wait + wait * random() * 0.2, floor))
        default:
            opened.close()
            return reconnectDelay(after: opened.status >= 500 ? .server : .network)
        }
    }

    private func failed(_ error: Error) -> TimeInterval? {
        let apiError = error as? APIError
        if apiError == .sessionChanged || apiError?.endsSession == true || apiError?.statusCode == 403 {
            stopped = true
            status = .stopped
            return nil
        }
        if case .rateLimited(let seconds, _) = apiError {
            let wait = TimeInterval(max(seconds, 1))
            return waiting(wait + wait * random() * 0.2)
        }
        return backoff()
    }

    /// One open stream's own state. Two can be open for a moment during an
    /// R2 handover; everything else only ever sees one.
    @MainActor
    private final class LiveStream {
        let response: EventStreamResponse
        let connectedAt: TimeInterval
        var lastActivity: TimeInterval
        var reader: Task<Void, Never>?
        /// The server's `: reconnect` arrived on a stream that had held.
        var plannedClose = false
        /// The transport threw (a network failure).
        var failed = false
        /// Dropped on purpose by this client (watchdog, a handover).
        var abandoned = false
        /// The consumer is done with this stream; no handover may land on it.
        var ended = false
        /// The stream a handover promoted in this one's place.
        var replacement: LiveStream?

        init(response: EventStreamResponse, connectedAt: TimeInterval) {
            self.response = response
            self.connectedAt = connectedAt
            self.lastActivity = connectedAt
        }
    }

    private enum DropCause {
        /// The request failed before the stream opened, or this client dropped
        /// the stream itself (watchdog, handover): its own link, 0.5–1 s.
        case network
        /// R2 item 6: an open stream's transport failed: a fleet event, 0–10 s.
        case reset
        case server
        case planned
    }

    private static func isPlannedClose(_ line: String) -> Bool {
        line.hasPrefix(":") && line.dropFirst().trimmingCharacters(in: .whitespaces) == "reconnect"
    }

    private func startReader(_ stream: LiveStream, onFirstLine: (@MainActor () -> Void)? = nil) {
        openStreams += 1
        maxOpenStreams = max(maxOpenStreams, openStreams)
        let lines = stream.response.lines
        let minimumUptime = configuration.plannedCloseMinimumUptime
        stream.reader = Task { @MainActor [weak self] in
            var parser = SSEParser()
            var firstLine = onFirstLine
            do {
                for try await line in lines {
                    guard let self else { return }
                    let current = self.now()
                    stream.lastActivity = current
                    if let callback = firstLine {
                        firstLine = nil
                        callback()
                    }
                    if RealtimeClient.isPlannedClose(line), current - stream.connectedAt >= minimumUptime {
                        stream.plannedClose = true
                    }
                    if let event = parser.feed(line) { self.receive(event) }
                }
            } catch {
                // A transport error ends this stream; the loop reconnects.
                stream.failed = true
            }
        }
    }

    private func finish(_ stream: LiveStream) {
        stream.ended = true
        stream.reader?.cancel()
        stream.response.close()
        openStreams = max(0, openStreams - 1)
    }

    private func consume(_ opened: EventStreamResponse) async -> TimeInterval? {
        var stream = LiveStream(response: opened, connectedAt: now())
        startReader(stream)
        while true {
            connections += 1
            status = .connected
            if needsReconcile { scheduleReconcile() }
            let watched = stream
            let watchdog = Task { @MainActor [weak self] in
                await self?.watch(watched)
            }
            let handover = scheduleHandover(from: stream)
            if let reader = stream.reader {
                await withTaskCancellationHandler {
                    await reader.value
                } onCancel: {
                    reader.cancel()
                }
            }
            // Synchronously, before anything else can run on the main actor:
            // a handover's first line arriving after this never lands.
            stream.ended = true
            watchdog.cancel()
            handover?.cancel()
            let replacement = stream.replacement
            finish(stream)
            if let replacement {
                guard !Task.isCancelled, canConnect else {
                    finish(replacement)
                    return nil
                }
                handovers += 1
                // The handover chain counts as one sustained connection.
                if now() - stream.connectedAt >= configuration.sustainedConnection { attempt = 0 }
                stream = replacement
                continue
            }
            reconcile.set(nil)
            guard !Task.isCancelled, canConnect else { return nil }
            if now() - stream.connectedAt >= configuration.sustainedConnection { attempt = 0 }
            // `abandoned` first: the watchdog's cancel also makes the read throw.
            let cause: DropCause =
                stream.plannedClose ? .planned
                : stream.abandoned ? .network
                : stream.failed ? .reset
                : .server
            return reconnectDelay(after: cause)
        }
    }

    /// Drops the stream when nothing (not even a keepalive) arrived for
    /// 2 × keepalive.
    private func watch(_ stream: LiveStream) async {
        let limit = configuration.watchdog
        while !Task.isCancelled {
            let remaining = limit - (now() - stream.lastActivity)
            if remaining <= 0 {
                stream.abandoned = true
                stream.reader?.cancel()
                return
            }
            do {
                try await sleeper(remaining)
            } catch {
                return
            }
        }
    }

    // MARK: - R2 make-before-break

    /// Arms the refresh-ahead for a stream opened with a readable token
    /// expiry, at a jittered 60–120 s before `exp`; nil when there is none or
    /// it would be too soon (see `minimumHandoverDelay`).
    private func scheduleHandover(from stream: LiveStream) -> Task<Void, Never>? {
        guard let expiry = stream.response.tokenExpiry else { return nil }
        let lifetime = min(expiry.lifetime > 0 ? expiry.lifetime : configuration.defaultTokenLifetime, 24 * 3600)
        let lead = configuration.handoverLeadMin + random() * (configuration.handoverLeadMax - configuration.handoverLeadMin)
        let remaining = min(expiry.expiresAt.timeIntervalSince(wallNow()), lifetime)
        var delay = remaining - lead
        guard delay >= configuration.minimumHandoverDelay else { return nil }
        // At most one refresh-ahead per half token lifetime, whatever the
        // device clock says (a clock running behind or ahead must never turn
        // this into a refresh loop). Later than that is fine: the server
        // then closes the stream at `exp` and the ordinary reconnect follows.
        if let last = lastHandoverAttempt {
            delay = max(delay, last + lifetime / 2 - now())
        }
        // Bounded, whatever the token claims (a later close is always safe).
        let wait = min(delay, 24 * 3600)
        let sleeper = self.sleeper
        return Task { @MainActor [weak self] in
            do {
                try await sleeper(wait)
            } catch {
                return
            }
            await self?.handOver(from: stream)
        }
    }

    private func handOver(from current: LiveStream) async {
        guard canConnect, !current.ended, !Task.isCancelled else { return }
        lastHandoverAttempt = now()
        do {
            try await transport.refreshAhead(streamTokenExpiresAt: current.response.tokenExpiry?.expiresAt ?? .distantPast)
        } catch {
            guard !Task.isCancelled else { return }
            if Self.endsSession(error) {
                // The refresh was rejected: the session already ended through
                // the usual expiry path. Signed out stays signed out.
                stop()
            }
            // Anything else (offline, timeout, 5xx): keep this stream; the
            // server's close at `exp` and the ordinary reconnect take over.
            return
        }
        guard !Task.isCancelled, canConnect, !current.ended else { return }
        if await identityChanged() { return }
        let next: EventStreamResponse
        do {
            next = try await transport.open()
        } catch {
            if !Task.isCancelled, Self.endsSession(error) { stop() }
            return
        }
        guard !Task.isCancelled, canConnect, !current.ended else {
            next.close()
            return
        }
        if await identityChanged() {
            next.close()
            return
        }
        switch next.status {
        case 200:
            break
        case 401, 403:
            next.close()
            stop()
            return
        default:
            // 429 (the per-user cap), 204, 5xx: keep the current stream.
            next.close()
            return
        }
        let incoming = LiveStream(response: next, connectedAt: now())
        startReader(incoming) { [weak self] in
            // The first line (`: connected`) proves the new stream's
            // subscription is live: only now is the old one closed.
            guard let self, !current.ended, !incoming.abandoned else { return }
            if self.now() - current.lastActivity >= self.configuration.keepalive {
                // The old stream had gone quiet: events may have been missed.
                self.needsReconcile = true
            }
            current.replacement = incoming
            current.abandoned = true
            current.reader?.cancel()
        }
        // Bounded: no first line within one keepalive → give the new stream up.
        do {
            try await sleeper(configuration.keepalive)
        } catch {
            // Cancelled: the old stream ended (or the client stopped).
        }
        if current.replacement !== incoming {
            incoming.abandoned = true
            finish(incoming)
        }
    }

    private static func endsSession(_ error: Error) -> Bool {
        let apiError = error as? APIError
        return apiError == .sessionChanged || apiError?.endsSession == true || apiError?.statusCode == 403
    }

    // MARK: - Backoff

    private func reconnectDelay(after cause: DropCause) -> TimeInterval {
        if cause == .planned { attempt = 0 }
        if attempt == 0, cause != .network {
            attempt = 1
            return waiting(random() * configuration.firstRetrySpread)
        }
        return backoff()
    }

    private func scheduleReconcile() {
        let delay = random() * configuration.reconcileSpread
        let sleeper = self.sleeper
        reconcile.set(Task { @MainActor [weak self] in
            if delay > 0 {
                do {
                    try await sleeper(delay)
                } catch {
                    return
                }
            }
            guard let self else { return }
            self.reconcile.detach()
            guard self.status == .connected, self.needsReconcile else { return }
            self.needsReconcile = false
            self.onReconnect?()
        })
    }

    private func backoff() -> TimeInterval {
        attempt += 1
        return waiting(backoffStep())
    }

    /// The jittered step for the current `attempt` (1 s ×2 up to 30 s).
    private func backoffStep() -> TimeInterval {
        let base = min(configuration.maxBackoff, configuration.baseBackoff * pow(2.0, Double(min(max(attempt - 1, 0), 20))))
        // 50–100 % of the step: phones that lost the server together do not
        // come back together.
        return base * (0.5 + random() * 0.5)
    }

    private func waiting(_ seconds: TimeInterval) -> TimeInterval {
        needsReconcile = true
        status = .waiting
        lastDelay = seconds
        return seconds
    }

    private func retryAfter(_ header: String?) -> TimeInterval {
        guard let header, !header.trimmingCharacters(in: .whitespaces).isEmpty else {
            return configuration.defaultRetryAfter
        }
        return boundedRetryAfter(header) ?? clampRetryAfter(TimeInterval(RetryAfter.seconds(from: header, now: wallNow())))
    }

    /// A readable Retry-After, clamped to `minRetryAfter`…`maxRetryAfter`; nil when absent or unreadable.
    private func boundedRetryAfter(_ header: String?) -> TimeInterval? {
        guard let seconds = RetryAfter.parse(header, now: wallNow()) else { return nil }
        return clampRetryAfter(TimeInterval(seconds))
    }

    private func clampRetryAfter(_ seconds: TimeInterval) -> TimeInterval {
        min(configuration.maxRetryAfter, max(configuration.minRetryAfter, seconds))
    }

    private func identityChanged() async -> Bool {
        guard let identity, let startIdentity else { return false }
        let current = await identity()
        guard current != startIdentity else { return false }
        stop()
        return true
    }

    // MARK: - Events

    private func receive(_ event: SSEEvent) {
        guard let envelope = RealtimeEnvelope.parse(event.data) else { return }
        // The server already re-checks the recipient; this is defence in depth. No known user: nothing is applied.
        guard let userId, envelope.targetUserId.lowercased() == userId.lowercased() else { return }
        guard remember(envelope.eventId) else { return }
        pendingTypes.insert(envelope.type)
        guard !dispatch.isArmed else { return }
        let sleeper = self.sleeper
        let delay = configuration.coalesce
        dispatch.set(Task { @MainActor [weak self] in
            if delay > 0 {
                do {
                    try await sleeper(delay)
                } catch {
                    return
                }
            }
            guard let self else { return }
            self.dispatch.detach()
            let types = self.pendingTypes
            self.pendingTypes = []
            guard !types.isEmpty else { return }
            if await self.identityChanged() { return }
            self.onEvents?(types)
        })
    }

    /// Bounded FIFO dedupe; false for an id already seen.
    private func remember(_ eventId: String) -> Bool {
        let key = eventId.lowercased()
        guard seen.insert(key).inserted else { return false }
        seenOrder.append(key)
        if seenOrder.count > Self.dedupeWindow {
            seen.remove(seenOrder.removeFirst())
        }
        return true
    }
}

// MARK: - Event → store refresh maps

/// What a Staff identity refreshes for a set of event types. Only the
/// stores' existing reads; nothing from the event is written anywhere.
enum StaffRealtimeRefresh: Hashable, CaseIterable {
    case offers
    case attendance
    case history
    case unreadCount

    static func refreshes(for types: Set<String>) -> Set<StaffRealtimeRefresh> {
        var result = Set<StaffRealtimeRefresh>()
        for type in types {
            if type.hasPrefix("offer.") || type == "shift.updated" || type == "shift.cancelled" {
                result.insert(.offers)
            }
            if type == "attendance.changed" {
                result.insert(.attendance)
                result.insert(.history)
            }
            if type == "payroll.record_changed" { result.insert(.history) }
            if type == "notification.created" { result.insert(.unreadCount) }
        }
        return result
    }
}

/// The parts of the Venue Manager store an event can name (audit O3 / owner
/// M7). Each is one of the store's existing reads; nothing from an event is
/// written anywhere. Capabilities and the staff directory total are never
/// event-driven: they change only through the full refresh (first load,
/// resume, pull-to-refresh, the person's own change, a realtime reconnect).
enum VMRefreshArea: String, Hashable, CaseIterable, Sendable {
    /// `/shifts`: the events (times, status, filled seats). Venue and role
    /// names are reused; re-read only when a shift names one not known yet.
    case shifts
    /// `/offers`: each shift's team and the responses.
    case offers
    /// The first page of Sent Shifts "All" (with the tab counts), plus the
    /// first page of the tab on screen when it is another one.
    case sentShifts
    /// The Reports / History totals, and the report lists re-read (only
    /// while on screen, `VMReportReloadPolicy`).
    case reports
}

/// A Venue Manager identity: which areas a set of event types refreshes
/// (audit O3: "refresh only what they name"; before, every event re-ran the
/// full refresh, 9+ requests). The table is in ARCHITECTURE.md.
///
/// - offer responses (sent / accepted / declined / expired / rejected)
///   change the offer list and the request's offer counts, not a seat;
/// - `offer.confirmed` / `offer.withdrawn` move a seat as well, so the
///   shift's filled count and the report rows change too;
/// - shift edits and cancellations show on the events, Sent Shifts and the
///   reports; a cancellation also ends the shift's offers;
/// - a request is itself a shift row (pending approval / declined /
///   approved), so request events move Sent Shifts and the shifts;
/// - attendance changes the reports, and the first clock-in moves the
///   shift to `in_progress` (the Teams screen polls its own report: its
///   event is not wired yet, so it stays at 30 s).
///
/// An unknown type in one of these families (a newer server) refreshes
/// every area here, never fewer (fail safe). Other families (notifications,
/// payroll, navigation) refresh nothing, as before.
enum VMRealtimeRefresh {
    static func areas(for types: Set<String>) -> Set<VMRefreshArea> {
        var result = Set<VMRefreshArea>()
        for type in types {
            switch type {
            case "offer.sent", "offer.accepted", "offer.declined", "offer.expired", "offer.rejected":
                result.formUnion([VMRefreshArea.offers, .sentShifts])
            case "offer.confirmed", "offer.withdrawn":
                result.formUnion([VMRefreshArea.offers, .sentShifts, .shifts, .reports])
            case "shift.updated":
                result.formUnion([VMRefreshArea.shifts, .sentShifts, .reports])
            case "shift.cancelled":
                result.formUnion([VMRefreshArea.shifts, .sentShifts, .reports, .offers])
            case "shift_request.created", "shift_request.declined", "shift_request.approved":
                result.formUnion([VMRefreshArea.sentShifts, .shifts])
            case "attendance.changed":
                result.formUnion([VMRefreshArea.reports, .shifts])
            default:
                if type.hasPrefix("offer.") || type.hasPrefix("shift.") || type.hasPrefix("shift_request.") || type.hasPrefix("attendance.") {
                    result.formUnion(VMRefreshArea.allCases)
                }
            }
        }
        return result
    }

    static func needsRefresh(_ types: Set<String>) -> Bool { !areas(for: types).isEmpty }
}

/// At most one event-driven refresh of an area every `minimumGap` seconds
/// (audit O3 / owner M7: 5 s), the first one at once and one trailing
/// refresh for everything that arrived meanwhile — never dropped. This is
/// the "first + last" throttle (Combine `throttle(latest: true)`), kept per
/// area so a burst of attendance events never delays an offer refresh.
///
/// Only realtime events pass through here. The person's own actions
/// (pull-to-refresh, Retry, a change they made) call the store directly and
/// are never delayed; resume, push arrivals and a realtime reconnect run the
/// full refresh directly too.
@MainActor
final class VMEventRefreshGate {
    static let minimumGap: TimeInterval = 5

    let gap: TimeInterval
    /// Runs the areas due now (set by the owner after init).
    var onFire: (@MainActor (Set<VMRefreshArea>) -> Void)?

    private let sleeper: PollSleeper
    private let now: () -> TimeInterval
    private let timer = PollTimerHandle()
    private var lastFired: [VMRefreshArea: TimeInterval] = [:]
    /// Areas with a trailing refresh owed.
    private(set) var waiting = Set<VMRefreshArea>()

    /// `gap` defaults to `minimumGap` (5 s).
    init(
        gap: TimeInterval = 5,
        sleeper: @escaping PollSleeper = PollClock.live,
        now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.gap = gap
        self.sleeper = sleeper
        self.now = now
    }

    /// True while a trailing refresh is armed (tests and diagnostics).
    var isArmed: Bool { timer.isArmed }

    /// Areas some events named. An area not refreshed in the last `gap`
    /// seconds refreshes now; otherwise it is owed one trailing refresh,
    /// `gap` seconds after the last one.
    func request(_ areas: Set<VMRefreshArea>) {
        let current = now()
        var due = Set<VMRefreshArea>()
        for area in areas where !waiting.contains(area) {
            if let last = lastFired[area], current - last < gap {
                waiting.insert(area)
            } else {
                due.insert(area)
                lastFired[area] = current
            }
        }
        if !due.isEmpty { onFire?(due) }
        arm()
    }

    private func arm() {
        guard !waiting.isEmpty, !timer.isArmed else { return }
        let current = now()
        let gap = self.gap
        let next = waiting.compactMap { area -> TimeInterval? in
            guard let last = lastFired[area] else { return nil }
            return last + gap
        }.min() ?? current
        let delay = max(0, next - current)
        let sleeper = self.sleeper
        timer.set(Task { @MainActor [weak self] in
            do {
                try await sleeper(delay)
            } catch {
                return
            }
            guard let self else { return }
            self.timer.detach()
            self.fireDue()
        })
    }

    private func fireDue() {
        let current = now()
        let due = waiting.filter { area in
            guard let last = lastFired[area] else { return true }
            return last + gap <= current + 1e-9
        }
        waiting.subtract(due)
        for area in due { lastFired[area] = current }
        if !due.isEmpty { onFire?(due) }
        arm()
    }
}

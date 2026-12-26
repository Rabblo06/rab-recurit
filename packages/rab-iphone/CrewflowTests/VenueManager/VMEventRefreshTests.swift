import Combine
import XCTest
@testable import Crewflow

/// Owner M7 / audit O1 + O3 on iPhone (Venue Manager):
///
/// - O3: a realtime event refreshes only the areas it names
///   (`VMRealtimeRefresh.areas`), each at most once every 5 s
///   (`VMEventRefreshGate`: one at once, one trailing refresh, never
///   dropped). Before, every event re-ran the full refresh (9+ requests).
/// - The person's own action (pull-to-refresh, Retry, a change they made)
///   is never held back by that gap.
/// - Every event-driven read stays background-flagged (owner I1, #457).
/// - O1: Sent Shifts polls every 120 s while the stream is connected,
///   30 s otherwise (Teams keeps 30 s: its event is not wired).
///
/// Written, not run (no macOS here): CI only.
@MainActor
final class VMEventRefreshTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }
    private static let header = "X-Crewflow-Background"
    private static let allCaps = #"{"schedule.view":true,"venue.view":true,"staff.view":true,"report.view":true}"#
    private static let knownShift = #"{"data":[{"id":"s1","venueId":"v1","jobRoleId":"r1","createdBy":"u1","address":"1 High St","notes":null,"status":"partially_filled","startsAt":"2099-01-01T09:00:00.000Z","endsAt":"2099-01-01T17:00:00.000Z","requiredCount":3,"filledCount":1}],"total":1}"#
    private var subscriptions = Set<AnyCancellable>()

    override func setUp() async throws {
        try await super.setUp()
        URLProtocolStub.server.reset()
    }

    override func tearDown() async throws {
        subscriptions.removeAll()
        try await super.tearDown()
    }

    // MARK: - Backend

    /// A Venue Manager backend; `shifts` is the `/shifts` body (default: one
    /// shift at a known venue and role). `statusBox.forbidOffers` turns
    /// `/offers` into a 403.
    private func backend(shifts: String? = nil) {
        let capabilities = Self.allCaps
        let shifts = shifts ?? Self.knownShift
        let box = statusBox
        server.setHandler { request in
            let path = request.url?.path ?? ""
            switch true {
            case path.hasSuffix("/auth/capabilities"): return .json(200, capabilities)
            // Before "/shifts": the report list path ends with "/shifts" too.
            case path.hasSuffix("/attendance/report/shifts"): return .fixture("vm_report_list")
            case path.hasSuffix("/shifts/sent"): return .fixture("vm_sent_shifts")
            case path.hasSuffix("/shifts"): return .json(200, shifts)
            case path.hasSuffix("/venues"): return .json(200, #"{"data":[{"id":"v1","name":"Hall"}],"total":1}"#)
            case path.hasSuffix("/job-roles"): return .json(200, #"[{"id":"r1","name":"Bartender"}]"#)
            case path.hasSuffix("/offers"):
                if box.forbidOffers { return .json(403, #"{"message":"Forbidden."}"#) }
                return .json(200, #"{"data":[],"total":0}"#)
            case path.hasSuffix("/staff/venue-directory"): return .fixture("vm_directory")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
    }

    private final class StatusBox: @unchecked Sendable {
        private let lock = NSLock()
        private var forbid = false
        var forbidOffers: Bool {
            get { lock.lock(); defer { lock.unlock() }; return forbid }
            set { lock.lock(); forbid = newValue; lock.unlock() }
        }
    }

    private let statusBox = StatusBox()

    /// What each request read (the store's areas plus the full-refresh-only reads).
    private func kind(_ request: URLRequest) -> String {
        let path = request.url?.path ?? ""
        switch true {
        case path.hasSuffix("/auth/capabilities"): return "capabilities"
        case path.hasSuffix("/attendance/report/shifts"): return "reports"
        case path.hasSuffix("/shifts/sent"): return "sent"
        case path.hasSuffix("/shifts"): return "shifts"
        case path.hasSuffix("/venues"): return "venues"
        case path.hasSuffix("/job-roles"): return "roles"
        case path.hasSuffix("/offers"): return "offers"
        case path.hasSuffix("/staff/venue-directory"): return "directory"
        default: return path
        }
    }

    private func requests(after index: Int) -> [URLRequest] {
        Array(server.requests.dropFirst(index))
    }

    private func kinds(after index: Int) -> Set<String> {
        Set(requests(after: index).map(kind))
    }

    private func assertAllMarked(_ requests: [URLRequest], _ what: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(requests.isEmpty, "\(what): nothing was sent", file: file, line: line)
        let unmarked = requests.filter { $0.value(forHTTPHeaderField: Self.header) != "1" }
        XCTAssertTrue(unmarked.isEmpty, "\(what): sent without \(Self.header): \(unmarked.compactMap { $0.url?.path })",
                      file: file, line: line)
    }

    private func loadedStore(gate: VMEventRefreshGate? = nil) async -> VenueManagerStore {
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1", eventGate: gate)
        await store.refresh()
        XCTAssertNil(store.error)
        XCTAssertNotNil(store.updatedAt)
        return store
    }

    private func reportReads(after index: Int) -> Int {
        requests(after: index).filter { kind($0) == "reports" }.count
    }

    // MARK: - O3: the event → area table

    func testEachEventTypeNamesOnlyItsAreas() {
        let table: [String: Set<VMRefreshArea>] = [
            "offer.sent": [.offers, .sentShifts],
            "offer.accepted": [.offers, .sentShifts],
            "offer.declined": [.offers, .sentShifts],
            "offer.expired": [.offers, .sentShifts],
            "offer.rejected": [.offers, .sentShifts],
            "offer.confirmed": [.offers, .sentShifts, .shifts, .reports],
            "offer.withdrawn": [.offers, .sentShifts, .shifts, .reports],
            "shift.updated": [.shifts, .sentShifts, .reports],
            "shift.cancelled": [.shifts, .sentShifts, .reports, .offers],
            "shift_request.created": [.sentShifts, .shifts],
            "shift_request.declined": [.sentShifts, .shifts],
            "shift_request.approved": [.sentShifts, .shifts],
            "attendance.changed": [.reports, .shifts],
        ]
        for (type, expected) in table {
            XCTAssertEqual(VMRealtimeRefresh.areas(for: [type]), expected, type)
        }
        XCTAssertEqual(VMRealtimeRefresh.areas(for: ["offer.accepted", "attendance.changed"]), [.offers, .sentShifts, .reports, .shifts],
                       "a coalesced batch is the union of what each type names")
    }

    func testOtherFamiliesRefreshNothingAndAnUnknownTypeInAKnownFamilyRefreshesEveryArea() {
        XCTAssertTrue(VMRealtimeRefresh.areas(for: ["notification.created", "payroll.record_changed", "navigation_layout.saved"]).isEmpty)
        XCTAssertFalse(VMRealtimeRefresh.needsRefresh(["notification.created"]))
        for type in ["offer.reassigned", "shift.moved", "shift_request.reopened", "attendance.reviewed"] {
            XCTAssertEqual(VMRealtimeRefresh.areas(for: [type]), Set(VMRefreshArea.allCases), "\(type): fail safe, never fewer")
        }
    }

    // MARK: - O3: an event refreshes only its named area

    func testAttendanceEventRereadsOnlyTheReportsAndTheShifts() async {
        backend()
        let store = await loadedStore()
        let before = server.requests.count
        let updated = store.updatedAt
        let reportsBefore = store.reportsRefreshedAt

        await store.refresh(areas: VMRealtimeRefresh.areas(for: ["attendance.changed"]))

        XCTAssertEqual(kinds(after: before), ["reports", "shifts"], "no capabilities, venues, roles, offers, sent or directory")
        XCTAssertEqual(requests(after: before).count, 3, "the two report totals and one shifts page (was 9+ requests)")
        assertAllMarked(requests(after: before), "attendance event")
        XCTAssertNotEqual(store.reportsRefreshedAt, reportsBefore, "the report lists on screen re-read")
        XCTAssertEqual(store.updatedAt, updated, "\"Updated at\" stays the last full refresh")
    }

    func testOfferResponseRereadsOnlyOffersAndTheSentShiftsFirstPage() async throws {
        backend()
        let store = await loadedStore()
        let before = server.requests.count
        let reportsBefore = store.reportsRefreshedAt

        await store.refresh(areas: VMRealtimeRefresh.areas(for: ["offer.accepted"]))

        XCTAssertEqual(kinds(after: before), ["offers", "sent"])
        let sent = try XCTUnwrap(requests(after: before).first { kind($0) == "sent" })
        let query = sent.url?.query ?? ""
        XCTAssertTrue(query.contains("view=all") && query.contains("page=1") && query.contains("limit=50"), "first page only: \(query)")
        assertAllMarked(requests(after: before), "offer event")
        XCTAssertEqual(store.reportsRefreshedAt, reportsBefore, "an offer response never re-reads the report lists")
    }

    func testRequestApprovalRereadsSentShiftsAndShiftsWithKnownNames() async {
        backend()
        let store = await loadedStore()
        let before = server.requests.count

        await store.refresh(areas: VMRealtimeRefresh.areas(for: ["shift_request.approved"]))

        XCTAssertEqual(kinds(after: before), ["sent", "shifts"], "venue and role names are reused")
        XCTAssertEqual(store.events.map(\.id), ["s1"])
        assertAllMarked(requests(after: before), "request event")
    }

    func testAShiftNamingAnUnknownVenueReReadsTheNamesOnlyOnce() async {
        let elsewhere = #"{"data":[{"id":"s2","venueId":"v2","jobRoleId":"r1","createdBy":"u1","address":"2 Low St","notes":null,"status":"published","startsAt":"2099-01-02T09:00:00.000Z","endsAt":"2099-01-02T17:00:00.000Z","requiredCount":1,"filledCount":0}],"total":1}"#
        backend(shifts: elsewhere)
        let store = await loadedStore()

        let first = server.requests.count
        await store.refresh(areas: [.shifts])
        XCTAssertEqual(kinds(after: first), ["shifts", "venues", "roles"], "an unknown venue id reads the names")
        XCTAssertEqual(store.events.first?.venue, "Venue unavailable", "still missing: shown as in the full refresh")

        let second = server.requests.count
        await store.refresh(areas: [.shifts])
        XCTAssertEqual(kinds(after: second), ["shifts"], "the same unknown id is not re-read on every event")
    }

    func testEveryAreaRefreshIsBackgroundAndThePersonsOwnRefreshIsNot() async {
        backend()
        let store = await loadedStore()
        XCTAssertTrue(server.requests.allSatisfy { $0.value(forHTTPHeaderField: Self.header) == nil },
                      "the first load is the person opening the app")

        let before = server.requests.count
        await store.refresh(areas: Set(VMRefreshArea.allCases))
        XCTAssertEqual(kinds(after: before), ["shifts", "offers", "sent", "reports"])
        assertAllMarked(requests(after: before), "every event-driven area")

        let own = server.requests.count
        await store.refresh() // pull-to-refresh / Retry / after the person's change
        XCTAssertTrue(requests(after: own).allSatisfy { $0.value(forHTTPHeaderField: Self.header) == nil })
    }

    func testNoAreaRefreshBeforeTheFirstLoad() async {
        backend()
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")
        await store.refresh(areas: Set(VMRefreshArea.allCases))
        XCTAssertTrue(server.requests.isEmpty, "the full first load owns an empty store")
    }

    func testAPermissionRefusalDuringAnAreaRefreshClearsEverything() async {
        backend()
        let store = await loadedStore()
        XCTAssertFalse(store.events.isEmpty)
        statusBox.forbidOffers = true

        await store.refresh(areas: [.offers, .reports])

        XCTAssertNotNil(store.error, "fail closed: a 403 never keeps records on screen")
        XCTAssertTrue(store.events.isEmpty)
        XCTAssertTrue(store.offers.isEmpty)
        XCTAssertNil(store.updatedAt)
    }

    func testAnAreaRefreshQueuedBehindAFullRefreshIsNotDropped() async {
        let caps = Self.allCaps
        let shifts = Self.knownShift
        let capsCalls = AtomicCounter()
        let release = DispatchSemaphore(value: 0)
        server.setHandler { request in
            let path = request.url?.path ?? ""
            switch true {
            case path.hasSuffix("/auth/capabilities"):
                if capsCalls.increment() == 2 { release.wait() }
                return .json(200, caps)
            case path.hasSuffix("/attendance/report/shifts"): return .fixture("vm_report_list")
            case path.hasSuffix("/shifts/sent"): return .fixture("vm_sent_shifts")
            case path.hasSuffix("/shifts"): return .json(200, shifts)
            case path.hasSuffix("/venues"): return .json(200, #"{"data":[{"id":"v1","name":"Hall"}],"total":1}"#)
            case path.hasSuffix("/job-roles"): return .json(200, #"[{"id":"r1","name":"Bartender"}]"#)
            case path.hasSuffix("/offers"): return .json(200, #"{"data":[],"total":0}"#)
            case path.hasSuffix("/staff/venue-directory"): return .fixture("vm_directory")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
        let store = await loadedStore()
        let before = server.requests.count

        let full = Task { await store.refresh(silent: true, background: true) } // e.g. a reconnect
        await waitUntil { capsCalls.value == 2 }
        let event = Task { await store.refresh(areas: [.reports]) }
        await settle()
        release.signal()
        await full.value
        await event.value

        XCTAssertEqual(reportReads(after: before), 4, "the full refresh's two totals, then the event's two: queued, never dropped")
    }

    func testThePersonsOwnSentShiftsReadRunsBehindAnAreaRefreshAndTheTimerPollDoesNot() async throws {
        let caps = Self.allCaps
        let shifts = Self.knownShift
        let reportCalls = AtomicCounter()
        let release = DispatchSemaphore(value: 0)
        server.setHandler { request in
            let path = request.url?.path ?? ""
            switch true {
            case path.hasSuffix("/auth/capabilities"): return .json(200, caps)
            case path.hasSuffix("/attendance/report/shifts"):
                // The first load reads two totals; the event's first read is held.
                if reportCalls.increment() == 3 { release.wait() }
                return .fixture("vm_report_list")
            case path.hasSuffix("/shifts/sent"): return .fixture("vm_sent_shifts")
            case path.hasSuffix("/shifts"): return .json(200, shifts)
            case path.hasSuffix("/venues"): return .json(200, #"{"data":[{"id":"v1","name":"Hall"}],"total":1}"#)
            case path.hasSuffix("/job-roles"): return .json(200, #"[{"id":"r1","name":"Bartender"}]"#)
            case path.hasSuffix("/offers"): return .json(200, #"{"data":[],"total":0}"#)
            case path.hasSuffix("/staff/venue-directory"): return .fixture("vm_directory")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
        let store = await loadedStore()
        let event = Task { await store.refresh(areas: [.reports]) }
        await waitUntil { reportCalls.value == 3 }

        let before = server.requests.count
        try await store.pollSentView(background: true)
        XCTAssertTrue(requests(after: before).isEmpty, "the timer poll yields to the refresh in flight")
        try await store.pollSentView(background: false)
        XCTAssertEqual(kinds(after: before), ["sent"], "a tab choice / coming back is the person's read: never skipped")
        XCTAssertNil(requests(after: before).first?.value(forHTTPHeaderField: Self.header))

        release.signal()
        await event.value
    }

    // MARK: - O3: at most once every 5 s per area (the gate)

    private func makeGate(_ clock: VirtualClock) -> VMEventRefreshGate {
        VMEventRefreshGate(sleeper: clock.sleeper, now: { clock.now })
    }

    func testTheGapIsFiveSeconds() {
        XCTAssertEqual(VMEventRefreshGate.minimumGap, 5)
        XCTAssertEqual(VMEventRefreshGate().gap, 5)
    }

    func testABurstOfTenEventsInFiveSecondsGivesOneImmediateAndOneTrailingRefresh() async {
        let clock = VirtualClock()
        let gate = makeGate(clock)
        var fired: [Set<VMRefreshArea>] = []
        gate.onFire = { fired.append($0) }

        gate.request([.reports])
        XCTAssertEqual(fired, [[.reports]], "the first event refreshes at once")
        for index in 2...10 {
            clock.advance(0.5)
            gate.request([.reports])
            if index == 2 { await waitUntil { clock.pending == 1 } }
        }
        XCTAssertEqual(clock.now, 4.5, accuracy: 1e-9)
        XCTAssertEqual(fired.count, 1, "nothing more inside the 5 s gap")
        XCTAssertEqual(gate.waiting, [.reports])
        XCTAssertEqual(clock.requested.count, 1, "one trailing timer for the whole burst")
        XCTAssertEqual(clock.requested.first ?? 0, 4.5, accuracy: 1e-9, "due 5 s after the first refresh")

        clock.advance(0.5)
        await waitUntil { fired.count == 2 }
        XCTAssertEqual(fired.last ?? [], [.reports], "one trailing refresh for the other nine, never dropped")
        XCTAssertTrue(gate.waiting.isEmpty)

        clock.advance(60)
        await settle()
        XCTAssertEqual(fired.count, 2, "exactly one immediate + one trailing")
        XCTAssertFalse(gate.isArmed)
    }

    func testAreasAreGatedIndependently() async {
        let clock = VirtualClock()
        let gate = makeGate(clock)
        var fired: [Set<VMRefreshArea>] = []
        gate.onFire = { fired.append($0) }

        gate.request([.reports])
        clock.advance(1)
        gate.request([.offers, .reports])
        XCTAssertEqual(fired, [[.reports], [.offers]], "an offer refresh is never held back by an attendance burst")
        XCTAssertEqual(gate.waiting, [.reports])

        await waitUntil { clock.pending == 1 }
        clock.advance(4)
        await waitUntil { fired.count == 3 }
        XCTAssertEqual(fired.last ?? [], [.reports])
    }

    func testAQuietAreaRefreshesAtOnceAgainAfterTheGap() {
        let clock = VirtualClock()
        let gate = makeGate(clock)
        var fired = 0
        gate.onFire = { _ in fired += 1 }

        gate.request([.sentShifts])
        clock.advance(5)
        gate.request([.sentShifts])
        XCTAssertEqual(fired, 2, "5 s after the last refresh, the next event is immediate again")
        XCTAssertFalse(gate.isArmed)
    }

    func testABurstThroughTheStoreSendsOneImmediateAndOneTrailingBackgroundRead() async {
        backend()
        let clock = VirtualClock()
        let store = await loadedStore(gate: makeGate(clock))
        let before = server.requests.count

        store.applyRealtime(["attendance.changed"])
        await waitUntil { self.reportReads(after: before) == 2 }
        for index in 2...10 {
            clock.advance(0.5)
            store.applyRealtime(["attendance.changed"])
            if index == 2 { await waitUntil { clock.pending == 1 } }
        }
        await settle()
        XCTAssertEqual(reportReads(after: before), 2, "inside the gap: nothing more")

        clock.advance(0.5)
        await waitUntil { self.reportReads(after: before) == 4 }
        await settle()
        XCTAssertEqual(kinds(after: before), ["reports", "shifts"], "only the named areas, both times")
        assertAllMarked(requests(after: before), "event burst")
    }

    func testThePersonsOwnRefreshBypassesTheGapAndTheOwedRefreshStillRuns() async {
        backend()
        let clock = VirtualClock()
        let store = await loadedStore(gate: makeGate(clock))
        let before = server.requests.count

        store.applyRealtime(["attendance.changed"])
        await waitUntil { self.reportReads(after: before) == 2 }
        store.applyRealtime(["attendance.changed"])
        XCTAssertEqual(store.eventGate.waiting, [.reports, .shifts], "owed a trailing refresh")
        await waitUntil { clock.pending == 1 }

        // Pull-to-refresh 1 s later: immediate, unmarked, whatever the gate holds.
        clock.advance(1)
        let own = server.requests.count
        await store.refresh()
        let ownReads = requests(after: own)
        XCTAssertTrue(ownReads.contains { kind($0) == "capabilities" }, "the full refresh ran now, not after the gap")
        XCTAssertTrue(ownReads.allSatisfy { $0.value(forHTTPHeaderField: Self.header) == nil }, "the person's own read")

        XCTAssertEqual(store.eventGate.waiting, [.reports, .shifts], "the owed refresh is never dropped")
        let trailing = server.requests.count
        clock.advance(4)
        await waitUntil { self.reportReads(after: trailing) == 2 }
        assertAllMarked(requests(after: trailing), "the owed trailing refresh")
    }

    // MARK: - O1: Sent Shifts 120 s while live

    func testSentShiftsPollsEvery120SecondsOnlyWhileTheStreamIsConnected() {
        XCTAssertEqual(VMSentShiftsScreen.pollInterval, 30, "today's interval is unchanged")
        XCTAssertEqual(VMSentShiftsScreen.realtimeFallbackInterval, 120)
        XCTAssertEqual(VMSentShiftsScreen.interval(live: true), 120)
        XCTAssertEqual(VMSentShiftsScreen.interval(live: false), 30)

        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")
        XCTAssertFalse(store.liveUpdates)
        store.setRealtimeStatus(.connected)
        XCTAssertTrue(store.liveUpdates)
        for status: RealtimeClient.Status in [.idle, .connecting, .waiting, .disabled, .stopped] {
            store.setRealtimeStatus(status)
            XCTAssertFalse(store.liveUpdates, "\(status) keeps 30 s")
        }
    }

    func testSentShiftsPollSlowsToTwoMinutesWhileLiveAndReturnsToThirtySeconds() async {
        backend()
        let store = await loadedStore()
        let clock = VirtualClock()
        let poll = PollScheduler(interval: VMSentShiftsScreen.pollInterval, refreshOnResume: false, random: { 0.5 }, sleeper: clock.sleeper)
        // The same glue as VMSentShiftsScreen (`onReceive(store.$liveUpdates)`).
        store.$liveUpdates
            .sink { live in poll.setInterval(VMSentShiftsScreen.interval(live: live)) }
            .store(in: &subscriptions)
        await poll.start(foreground: true, visible: true) { trigger in
            try await store.pollSentView(background: trigger.isBackground)
        }
        await waitUntil { clock.pending == 1 }
        XCTAssertEqual(poll.interval, 30)

        let before = server.requests.count
        store.setRealtimeStatus(.connected)
        await waitUntil { poll.interval == 120 }
        await waitUntil { clock.pending == 1 && clock.requested.last == 120 }
        clock.advance(60)
        await settle()
        XCTAssertTrue(requests(after: before).isEmpty, "no 30 s poll while the stream is live")
        clock.advance(60)
        await waitUntil { self.requests(after: before).count == 1 }
        XCTAssertEqual(requests(after: before).first.map { kind($0) }, "sent")
        assertAllMarked(requests(after: before), "the 120 s safety-net poll")

        store.setRealtimeStatus(.waiting)
        await waitUntil { poll.interval == 30 }
        await waitUntil { clock.requested.last == 30 }
        poll.stop()
    }
}

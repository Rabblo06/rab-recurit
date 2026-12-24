import SwiftUI
import XCTest
@testable import Crewflow

/// Owner I1 (2026-12-19) on iPhone: every automatic request carries
/// `X-Crewflow-Background: 1`, so polls, resume refreshes and event-driven
/// re-reads never slide the server's idle window (a platform administrator's
/// is 30 minutes; the server half is
/// `platform-admin-idle-30min.integration.spec.ts`, which replays exactly
/// these Swift headers). The person's own reads (pull-to-refresh, taps,
/// opening a screen) are never marked.
///
/// Also audit O2 (resume refreshes only after real backgrounding, never on
/// `inactive → active`) and S9 / F1 (the Venue Manager report lists re-read
/// background-flagged and only while on screen).
///
/// The iPhone app has no platform-admin surface: a platform administrator
/// gets the console entry screen, which loads no mobile data. So the
/// client-side half of the 30-minute test is the sweep below: every
/// automatic call site, run against a recording server, sends nothing
/// unmarked.
@MainActor
final class BackgroundMarkingTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }
    private static let header = "X-Crewflow-Background"
    private static let allCaps = #"{"schedule.view":true,"venue.view":true,"staff.view":true,"report.view":true}"#

    override func setUp() async throws {
        try await super.setUp()
        URLProtocolStub.server.reset()
    }

    // MARK: - O2: resume only after real backgrounding

    func testInactiveToActiveNeverRefreshes() {
        var gate = ResumeGate()
        // Notification shade / Control Centre / a system alert.
        XCTAssertFalse(gate.shouldRefresh(on: .inactive))
        XCTAssertFalse(gate.shouldRefresh(on: .active), "inactive → active is not a return to the app")
        XCTAssertFalse(gate.shouldRefresh(on: .inactive))
        XCTAssertFalse(gate.shouldRefresh(on: .active))
    }

    func testBackgroundToActiveRefreshesExactlyOnce() {
        var gate = ResumeGate()
        XCTAssertFalse(gate.shouldRefresh(on: .inactive))
        XCTAssertFalse(gate.shouldRefresh(on: .background))
        XCTAssertFalse(gate.shouldRefresh(on: .inactive), "still on the way back")
        XCTAssertTrue(gate.shouldRefresh(on: .active), "a real return from the background")
        XCTAssertFalse(gate.wasBackgrounded)

        // The next shade pull after that return does not refresh again.
        XCTAssertFalse(gate.shouldRefresh(on: .inactive))
        XCTAssertFalse(gate.shouldRefresh(on: .active))

        // A direct background → active (no inactive in between) counts too.
        XCTAssertFalse(gate.shouldRefresh(on: .background))
        XCTAssertTrue(gate.shouldRefresh(on: .active))
    }

    func testResumeTriggerIsBackgroundAndTheScreenTriggersAreNot() {
        XCTAssertTrue(PollTrigger.timer.isBackground)
        XCTAssertTrue(PollTrigger.resume.isBackground, "a resume refresh is automatic traffic")
        XCTAssertFalse(PollTrigger.manual.isBackground, "pull-to-refresh is the person's own read")
        XCTAssertFalse(PollTrigger.visible.isBackground, "the person navigated to the screen")
    }

    // MARK: - S9 / F1: report lists re-read only while on screen

    func testReportListReReadsAtOnceWhileOnScreen() {
        var policy = VMReportReloadPolicy()
        XCTAssertTrue(policy.storeRefreshed(visible: true))
        XCTAssertFalse(policy.missed)
        XCTAssertFalse(policy.becameVisible(true), "nothing was missed")
    }

    func testHiddenReportListWaitsAndCatchesUpOnceWhenShown() {
        var policy = VMReportReloadPolicy()
        XCTAssertFalse(policy.storeRefreshed(visible: false), "a hidden tab never reads")
        XCTAssertFalse(policy.storeRefreshed(visible: false), "however many refreshes land")
        XCTAssertTrue(policy.missed)
        XCTAssertFalse(policy.becameVisible(false), "still hidden")
        XCTAssertTrue(policy.becameVisible(true), "one catch-up read when it is on screen again")
        XCTAssertFalse(policy.becameVisible(true), "only one")
    }

    func testThePersonsOwnReadClearsAMissedRefresh() {
        var policy = VMReportReloadPolicy()
        XCTAssertFalse(policy.storeRefreshed(visible: false))
        // Coming back from a report reloads the list (the person's own read).
        policy.reloaded()
        XCTAssertFalse(policy.becameVisible(true), "no second, automatic read on top of it")
    }

    func testAutomaticReportReReadIsBackgroundOnceTheListHasLoaded() {
        XCTAssertTrue(VMReportReloadPolicy.isBackground(loadedBefore: true))
        XCTAssertFalse(VMReportReloadPolicy.isBackground(loadedBefore: false), "the first page is the person opening the list")
    }

    func testReportListReadCarriesTheMarkOnlyWhenAutomatic() async throws {
        venueManagerBackend()
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")

        _ = try await store.reportList(bucket: .current, background: true)
        let automatic = try XCTUnwrap(server.requests(containing: "/attendance/report/shifts").last)
        XCTAssertEqual(automatic.value(forHTTPHeaderField: Self.header), "1")
        XCTAssertTrue((automatic.url?.query ?? "").contains("bucket=current"))

        _ = try await store.reportList(bucket: .history)
        let own = try XCTUnwrap(server.requests(containing: "/attendance/report/shifts").last)
        XCTAssertNil(own.value(forHTTPHeaderField: Self.header), "first page / pull-to-refresh / Retry")
        XCTAssertTrue((own.url?.query ?? "").contains("bucket=history"))

        _ = try await store.reportList(bucket: .history, page: 2)
        XCTAssertNil(server.requests(containing: "/attendance/report/shifts").last?.value(forHTTPHeaderField: Self.header),
                     "load more is the person scrolling")
    }

    // MARK: - Resume refreshes are background-flagged

    func testVenueManagerResumeRefreshIsBackground() async {
        venueManagerBackend()
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")

        await store.refreshOnResume()

        XCTAssertNil(store.error)
        XCTAssertNotNil(store.updatedAt)
        assertAllMarked(server.requests, "every read of the full refresh")
        XCTAssertFalse(server.requests(containing: "/attendance/report/shifts").isEmpty, "report totals included")
        XCTAssertFalse(server.requests(containing: "/staff/venue-directory").isEmpty, "directory total included")
    }

    func testVenueManagerOwnRefreshIsNeverBackground() async {
        venueManagerBackend()
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")

        await store.refresh() // first load / pull-to-refresh / after the person's change

        XCTAssertFalse(server.requests.isEmpty)
        XCTAssertTrue(server.requests.allSatisfy { $0.value(forHTTPHeaderField: Self.header) == nil })
    }

    func testStaffResumeRefreshIsBackground() async {
        staffBackend()
        let store = makeStaffStore()

        await store.refreshOnResume()

        XCTAssertFalse(server.requests(containing: "/offers/mine").isEmpty)
        XCTAssertFalse(server.requests(containing: "/attendance/me/active").isEmpty)
        XCTAssertFalse(server.requests(containing: "/notifications/unread-count").isEmpty)
        assertAllMarked(server.requests, "offers, active attendance and the unread count")
    }

    func testStaffPullToRefreshIsNeverBackground() async {
        staffBackend()
        let store = makeStaffStore()

        await store.refreshAll()

        XCTAssertFalse(server.requests.isEmpty)
        XCTAssertTrue(server.requests.allSatisfy { $0.value(forHTTPHeaderField: Self.header) == nil })
    }

    func testCheckInReReadIsBackgroundAndTheFirstReadIsNot() async throws {
        staffBackend()
        let store = makeStaffStore()

        _ = await store.loadCheckIn(shiftId: StaffFixtures.shiftId)
        XCTAssertNil(try XCTUnwrap(server.requests(containing: "/check-in").last).value(forHTTPHeaderField: Self.header),
                     "opening the clock screen")

        _ = await store.loadCheckIn(shiftId: StaffFixtures.shiftId, background: true)
        XCTAssertEqual(try XCTUnwrap(server.requests(containing: "/check-in").last).value(forHTTPHeaderField: Self.header), "1",
                       "the re-read after resume")
    }

    // MARK: - No automatic request is ever sent unmarked

    func testEveryAutomaticStaffCallSiteIsMarked() async throws {
        staffBackend()
        let store = makeStaffStore()

        // Timer (the 30 s reconcile, unread count riding along).
        try? await store.pollReconcile(background: PollTrigger.timer.isBackground, unreadEveryRun: true)
        // Return from the background.
        await store.refreshOnResume()
        // Realtime events, every kind.
        await store.applyRealtime(Set(StaffRealtimeRefresh.allCases))
        // Realtime reconnect and push arrival (StaffRootView).
        try? await store.pollReconcile(background: true)
        await store.reconcile(background: true)
        await store.refreshUnreadCount(background: true)
        // Server boundaries (job detail / clock screen timers).
        await store.loadOffers(silent: true, background: true)
        await store.refreshActive(silent: true, background: true)
        await store.loadHistory(silent: true, background: true)
        // Clock screen re-reads after resume.
        _ = await store.loadCheckIn(shiftId: StaffFixtures.shiftId, background: true)
        try await StaffTeamLoader().load(shiftId: StaffFixtures.shiftId, background: true, using: store)

        for fragment in ["/offers/mine", "/attendance/me/active", "/attendance/me/history",
                         "/notifications/unread-count", "/check-in", "/team"] {
            XCTAssertFalse(server.requests(containing: fragment).isEmpty, "\(fragment) was exercised")
        }
        assertAllMarked(server.requests, "staff automatic traffic")
    }

    func testEveryAutomaticVenueManagerCallSiteIsMarked() async {
        venueManagerBackend()
        let store = VenueManagerStore(repository: vmRepository(), userId: "u1")

        // Return from the background, push arrival, realtime event / reconnect.
        await store.refreshOnResume()
        await store.refresh(silent: true, background: true)
        // Sent Shifts timer poll.
        try? await store.pollSentView(background: PollTrigger.timer.isBackground)
        // Teams timer poll and resume reload.
        _ = try? await store.report(for: VMFixture.shiftId, background: true)
        // A realtime event: only the areas it names (O3 / M7), every one of them here.
        await store.refresh(areas: Set(VMRefreshArea.allCases))
        // Report lists re-read after a store refresh (S9 / F1).
        _ = try? await store.reportList(bucket: .current, background: true)
        _ = try? await store.reportList(bucket: .history, background: true)

        for fragment in ["/auth/capabilities", "/shifts", "/venues", "/job-roles", "/offers", "/shifts/sent",
                         "/staff/venue-directory", "/attendance/report/shifts", "/attendance/report/shift/"] {
            XCTAssertFalse(server.requests(containing: fragment).isEmpty, "\(fragment) was exercised")
        }
        assertAllMarked(server.requests, "Venue Manager automatic traffic")
    }

    /// A platform administrator never gets a Staff or Venue Manager shell on
    /// the phone (whatever other roles the account holds), so no poll,
    /// resume refresh or stream runs for one: the console entry loads no
    /// mobile data.
    func testPlatformAdministratorGetsTheConsoleEntryNotAPollingShell() {
        let admin = CurrentUser(
            id: "00000000-0000-4000-8000-0000000000a1",
            email: "admin@example.com",
            firstName: "Pat",
            lastName: "Admin",
            organisationId: "00000000-0000-4000-8000-0000000000aa",
            roles: ["staff", "venue_manager"],
            isPlatformAdmin: true
        )
        XCTAssertEqual(admin.presentation, .admin)
        XCTAssertEqual(
            AppRoute.resolve(phase: .authenticated, presentation: admin.presentation, canAccessAuthenticatedUI: true),
            .console(unsupported: false)
        )
    }

    // MARK: - Helpers

    private func assertAllMarked(_ requests: [URLRequest], _ what: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(requests.isEmpty, "\(what): nothing was sent", file: file, line: line)
        let unmarked = requests.filter { $0.value(forHTTPHeaderField: Self.header) != "1" }
        XCTAssertTrue(unmarked.isEmpty,
                      "\(what): sent without \(Self.header): \(unmarked.compactMap { $0.url?.path })",
                      file: file, line: line)
    }

    private func staffBackend() {
        server.setHandler { request in
            let path = request.url?.path ?? ""
            switch true {
            case path.hasSuffix("/offers/mine"): return .json(200, #"{"data":[],"nextCursor":null}"#)
            case path.hasSuffix("/attendance/me/active"): return .json(200, StaffFixtures.activeJSON())
            case path.hasSuffix("/attendance/me/history"): return .json(200, "[]")
            case path.hasSuffix("/notifications/unread-count"): return .json(200, #"{"count":0}"#)
            case path.hasSuffix("/check-in"): return .json(200, StaffFixtures.checkInStateJSON())
            case path.hasSuffix("/team"): return .json(200, "[]")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
    }

    private func venueManagerBackend() {
        let capabilities = Self.allCaps
        server.setHandler { request in
            let path = request.url?.path ?? ""
            switch true {
            case path.hasSuffix("/auth/capabilities"): return .json(200, capabilities)
            // Before "/shifts": the report list path ends with "/shifts" too.
            case path.hasSuffix("/attendance/report/shifts"): return .fixture("vm_report_list")
            case path.contains("/attendance/report/shift/"): return .fixture("vm_shift_report")
            case path.hasSuffix("/shifts/sent"): return .fixture("vm_sent_shifts")
            case path.hasSuffix("/shifts"):
                return .json(200, #"{"data":[{"id":"s1","venueId":"v1","jobRoleId":"r1","createdBy":"u1","address":"1 High St","notes":null,"status":"partially_filled","startsAt":"2099-01-01T09:00:00.000Z","endsAt":"2099-01-01T17:00:00.000Z","requiredCount":3,"filledCount":1}],"total":1}"#)
            case path.hasSuffix("/venues"): return .json(200, #"{"data":[{"id":"v1","name":"Hall"}],"total":1}"#)
            case path.hasSuffix("/job-roles"): return .json(200, #"[{"id":"r1","name":"Bartender"}]"#)
            case path.hasSuffix("/offers"): return .json(200, #"{"data":[],"total":0}"#)
            case path.hasSuffix("/staff/venue-directory"): return .fixture("vm_directory")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
    }
}

import SwiftUI

enum VMReportBucket: String {
    case current, history

    var title: String { self == .current ? "Reports" : "History" }
    var heading: String { self == .current ? "Event staffing summaries" : "Past shifts and timesheets" }
    var intro: String {
        self == .current
            ? "Confirmed positions and remaining requirements.\nTap a shift to view attendance."
            : "Completed shifts, expired actions and sent timesheets."
    }
    var emptyTitle: String { self == .current ? "No current reports." : "No historical activity yet." }
    var emptyMessage: String {
        self == .current
            ? "Sent reports move to History five hours after delivery."
            : "Shifts appear here five hours after they end, or five hours after their timesheet is sent."
    }
}

/// When a report list re-reads after the shared `VenueManagerStore`
/// finished a refresh (audit S9 / security finding F1). The store refreshes
/// on resume, on push arrivals, on realtime events and after the Venue
/// Manager's own changes; a list that is not on screen (a hidden shell tab,
/// covered by a pushed report, the app in the background) must not answer
/// each of those with a read. It remembers the refresh instead and re-reads
/// once when it is on screen again.
///
/// The re-read is automatic traffic, so it is background-flagged (owner I1)
/// once the list has loaded before; a list's very first page is the person
/// opening it.
struct VMReportReloadPolicy: Equatable {
    /// A store refresh landed while the list was not on screen.
    private(set) var missed = false

    init() {}

    /// The store finished a refresh. True: re-read now. False: not on
    /// screen; remembered for `becameVisible`.
    mutating func storeRefreshed(visible: Bool) -> Bool {
        guard visible else {
            missed = true
            return false
        }
        missed = false
        return true
    }

    /// Visibility changed. True exactly once when the list is on screen
    /// again and a store refresh was missed meanwhile.
    mutating func becameVisible(_ visible: Bool) -> Bool {
        guard visible, missed else { return false }
        missed = false
        return true
    }

    /// Any re-read started (the person's own included): nothing is missed.
    mutating func reloaded() {
        missed = false
    }

    /// The flag for an automatic re-read: background once the list has
    /// loaded a page; the very first page is the person opening the list.
    static func isBackground(loadedBefore: Bool) -> Bool { loadedBefore }
}

/// Reports (`current`) and History (`history`) — Flutter `VenueReportsScreen`
/// / `VenueHistoryScreen`. Lists are filtered server-side against DB time
/// (five-hour policy); cards read the server lifecycle. History is also the
/// root of the History tab. A failed store refresh (e.g. a revoked
/// permission) replaces the list with the error state.
struct VMReportBucketScreen: View {
    let bucket: VMReportBucket
    let isRoot: Bool

    @EnvironmentObject private var store: VenueManagerStore
    @EnvironmentObject private var toasts: ToastCenter
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.shellTabActive) private var tabActive
    @State private var rows: [ReportSummary] = []
    @State private var total = 0
    @State private var page = 0
    @State private var loading = true
    @State private var loadingMore = false
    @State private var error: String?
    @State private var open: String?
    @State private var seenRefresh: Date?
    @State private var reloads = VMReportReloadPolicy()

    /// On screen: the selected shell tab (hidden tabs stay mounted), not
    /// covered by a pushed report, and the app not in the background.
    private func visible(tabActive: Bool) -> Bool {
        tabActive && open == nil && scenePhase != .background
    }

    var body: some View {
        VMPage(title: bucket.title, showBack: !isRoot) {
            if store.loading && store.updatedAt == nil {
                VMInlineLoading()
            } else if let storeError = store.error {
                VMLoadFailure(message: storeError) { Task { await store.refresh() } }
            } else if !store.allows(.reportView) {
                MessageCard(title: "Reports are not available for this account.", kind: .error).padding(ScheduleTokens.homeInset)
            } else if loading && rows.isEmpty {
                VMInlineLoading(label: "Loading reports")
            } else {
                list
            }
        }
        .task { if page == 0 { await reload() } }
        .onChange(of: store.reportsRefreshedAt) { refreshed in
            // The store re-read the report totals (a full refresh: resume,
            // push, reconnect, the person's change elsewhere; or an event
            // naming the reports, O3): re-read only while on screen.
            guard refreshed != seenRefresh else { return }
            seenRefresh = refreshed
            if reloads.storeRefreshed(visible: visible(tabActive: tabActive)) { automaticReload() }
        }
        .onChange(of: tabActive) { active in
            if reloads.becameVisible(visible(tabActive: active)) { automaticReload() }
        }
        .vmDestination($open, onReturn: { Task { await reload() } }) { VMShiftReportView(shiftId: $0) }
        .accessibilityIdentifier("vm.reports.\(bucket.rawValue)")
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                Text(bucket.heading).scheduleType(ScheduleType.heading).accessibilityAddTraits(.isHeader)
                Text(bucket.intro).scheduleType(ScheduleType.caption)
                if let error {
                    MessageCard(title: error, kind: .error, actionTitle: "Retry") { Task { await reload() } }
                }
                if rows.isEmpty && error == nil {
                    MessageCard(title: bucket.emptyTitle, message: bucket.emptyMessage)
                }
                ForEach(rows) { report in
                    VMReportEventCard(report: report) { open = report.shiftId }
                        .onAppear { if report.id == rows.last?.id { Task { await more() } } }
                }
                if loadingMore { VMInlineLoading(label: "Loading more reports") }
            }
            .padding(ScheduleTokens.homeInset)
            .frame(maxWidth: ScheduleTokens.contentMaxWidth)
            .frame(maxWidth: .infinity)
        }
        .refreshable { await reload() }
    }

    /// A re-read nobody asked for (S9 / F1): background-flagged once the
    /// list has loaded before.
    private func automaticReload() {
        let background = VMReportReloadPolicy.isBackground(loadedBefore: page > 0)
        Task { await reload(background: background) }
    }

    /// `background`: only the automatic re-read after a store refresh. The
    /// first page, pull-to-refresh, Retry and coming back from a report are
    /// the person's own reads.
    @MainActor
    private func reload(background: Bool = false) async {
        reloads.reloaded()
        guard store.allows(.reportView) else { return }
        loading = true
        error = nil
        do {
            let result = try await store.reportList(bucket: bucket, background: background)
            rows = result.data
            total = result.total
            page = 1
        } catch {
            let api = error as? APIError
            if api != .cancelled, api != .sessionChanged {
                // Never show an empty list on failure: keep the previous rows, say so.
                self.error = vmMessage(error, fallback: "Could not load reports.")
            }
        }
        loading = false
    }

    @MainActor
    private func more() async {
        guard !loadingMore, page > 0, rows.count < total else { return }
        loadingMore = true
        defer { loadingMore = false }
        do {
            let result = try await store.reportList(bucket: bucket, page: page + 1)
            let seen = Set(rows.map(\.shiftId))
            rows += result.data.filter { !seen.contains($0.shiftId) }
            total = result.total
            page += 1
        } catch {
            // The loaded rows stay usable; only "load more" failed.
            toasts.showError(error, fallback: "Could not load more reports.")
        }
    }
}

/// Reports / History card (Flutter `ReportEventCard`): lifecycle pill (the
/// server's `displayLabel`) + marker, role, venue, date/time, confirmed/open.
struct VMReportEventCard: View {
    let report: ReportSummary
    let onTap: () -> Void

    var body: some View {
        let life = report.lifecycle
        let look = reportLifecycleLook(life.displayStatus, label: life.displayLabel)
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top) {
                    VMFlowLayout(spacing: 6) {
                        VMPill(tone: look)
                        if let marker = reportMarker(life) {
                            VMPill(marker, background: RGBA(argb: 0xFFFFE4D6).color, foreground: VMColor.missingText)
                        }
                    }
                    Spacer(minLength: 8)
                    Image(systemName: "arrow.up.right").font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(VMColor.navy)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(Color.white))
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(VMText.displayRoleName(report.roleName)).scheduleType(ScheduleType.cardTitle.colored(VMColor.navy))
                    Text(report.venueName).scheduleType(ScheduleType.bodyStrong.colored(RGBA(argb: 0xFF64748B).color))
                }
                HStack(spacing: 18) {
                    ShiftMetaItem(systemImage: "calendar", label: CrewflowDateFormat.weekdayDay(report.startsAt))
                    ShiftMetaItem(systemImage: "clock", label: VMDate.reportTimeRange(report.startsAt, report.endsAt))
                }
                Divider()
                ShiftCardFooterLine("\(report.filledCount) / \(report.requiredCount) confirmed · \(report.open) open")
            }
            .multilineTextAlignment(.leading)
            .padding(EdgeInsets(top: 18, leading: 20, bottom: 18, trailing: 18))
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 24, style: .continuous).fill(look.card.color))
        }
        .buttonStyle(PressableButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the shift report")
        .accessibilityIdentifier("vm.report.card.\(report.shiftId)")
    }
}

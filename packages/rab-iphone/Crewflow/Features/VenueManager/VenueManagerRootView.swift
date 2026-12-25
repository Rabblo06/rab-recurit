import SwiftUI

/// Venue Manager app content for the shell in App/Shells.swift: one
/// `VenueManagerStore` for the signed-in identity (the shell is rebuilt on
/// every identity change), the four tabs, a silent, background-flagged full
/// refresh on resume from the background, and the realtime stream (Phase
/// C1b; the server answers 204 while `REALTIME_ENABLED=false`, which
/// disables it). An event refreshes only the areas it names, each at most
/// once every 5 s (`VenueManagerStore.applyRealtime`, audit O3 / owner M7);
/// a reconnect after a drop runs the full refresh (what was missed is
/// unknown). The stream's status sets Sent Shifts' poll (120 s while
/// connected, 30 s otherwise).
struct VenueManagerRootView: View {
    let tabs: [ShellTab]
    @EnvironmentObject private var environment: AppEnvironment
    @EnvironmentObject private var session: SessionCoordinator

    var body: some View {
        VenueManagerTabs(
            tabs: tabs,
            repository: VenueManagerRepository(api: environment.api),
            userId: session.user?.id ?? ""
        )
    }
}

private struct VenueManagerTabs: View {
    let tabs: [ShellTab]
    @StateObject private var store: VenueManagerStore
    @StateObject private var realtime: RealtimeClient
    @Environment(\.scenePhase) private var scenePhase
    @State private var resume = ResumeGate()

    init(tabs: [ShellTab], repository: VenueManagerRepository, userId: String) {
        self.tabs = tabs
        _store = StateObject(wrappedValue: VenueManagerStore(repository: repository, userId: userId))
        _realtime = StateObject(wrappedValue: RealtimeClient(transport: APIRealtimeTransport(api: repository.api)))
    }

    var body: some View {
        TabShell(tabs: tabs) { tab in
            switch tab.id {
            case "home": VMHomeView()
            case "calendar": VMCalendarView()
            case "history": VMReportBucketScreen(bucket: .history, isRoot: true)
            default: AccountProfileView()
            }
        }
        .environmentObject(store)
        .task { await store.refresh() }
        .task { await startRealtime() }
        .onAppear { realtime.setVisible(true) }
        .onDisappear { realtime.setVisible(false) }
        .onReceive(realtime.$status) { status in store.setRealtimeStatus(status) }
        .onChange(of: scenePhase) { phase in
            realtime.setForeground(phase != .background)
            // The full refresh reads every list: only after the app was
            // really in the background, not after the notification shade or
            // a system dialog (`inactive` only). Background-flagged (I1).
            if resume.shouldRefresh(on: phase) {
                Task { await store.refreshOnResume() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .crewflowPushActivity)) { note in
            // An arrival is background traffic (never slides the idle window); a tap is the user acting.
            let background = !PushActivity.isUserInitiated(note)
            Task { await store.refresh(silent: true, background: background) }
        }
    }

    @MainActor
    private func startRealtime() async {
        let store = self.store
        let api = store.repository.api
        await realtime.start(
            foreground: scenePhase != .background,
            identity: { await api.currentGeneration() },
            userId: store.userId.isEmpty ? nil : store.userId,
            onEvents: { types in
                // Only what the events name, at most once per area every 5 s; background-flagged.
                store.applyRealtime(types)
            },
            onReconnect: {
                Task { await store.refresh(silent: true, background: true) }
            }
        )
    }
}

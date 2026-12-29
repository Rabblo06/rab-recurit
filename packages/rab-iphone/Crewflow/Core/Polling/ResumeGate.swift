import SwiftUI

/// When a screen may refresh on returning to the app (audit O2): only after
/// the app was really in the background. `inactive → active` (the
/// notification shade, Control Centre, a system alert, the app switcher
/// opened and closed again) is not a return, so it never refreshes.
///
/// Feed it every `scenePhase` change; it answers true exactly once per real
/// `background → … → active` return. The refresh it allows is automatic
/// traffic, so callers send it background-flagged (owner I1).
struct ResumeGate: Equatable {
    private(set) var wasBackgrounded = false

    init() {}

    mutating func shouldRefresh(on phase: ScenePhase) -> Bool {
        if phase == .background {
            wasBackgrounded = true
            return false
        }
        guard phase == .active, wasBackgrounded else { return false }
        wasBackgrounded = false
        return true
    }
}

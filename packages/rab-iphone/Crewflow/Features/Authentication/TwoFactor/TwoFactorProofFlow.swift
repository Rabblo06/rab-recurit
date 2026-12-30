import SwiftUI

/// M12 (turn off): the current password AND a current code (TOTP or one
/// recovery code) in the same request (`StepUpReauthService.assertIdentityProof`,
/// requireFactor).
/// M13 (new recovery codes), owner rules R.2 (26 Dec 21:00, like Twenty): a
/// current authenticator code only. No password, and no recovery code (a backup
/// code can't create backup codes).
@MainActor
final class TwoFactorProofModel: ObservableObject {
    enum Action: Equatable {
        case turnOff
        case regenerate
    }

    enum Outcome: Equatable {
        /// 204 (an older server): off, and this session stays.
        case turnedOff
        /// 200 `{signedOut: true}` (owner rules R.1): every session of the
        /// account ended, this one included. The caller signs out at once.
        case signedOut
        case newCodes([String])
    }

    @Published var password = ""
    @Published var code = ""
    @Published var recoveryCode = ""
    @Published private(set) var useRecoveryCode = false
    @Published var acknowledged = false
    @Published private(set) var busy = false
    @Published private(set) var error: String?
    @Published private(set) var outcome: Outcome?

    let action: Action
    let hasPassword: Bool
    private let api: TwoFactorAPI

    init(action: Action, api: TwoFactorAPI, hasPassword: Bool) {
        self.action = action
        self.api = api
        self.hasPassword = hasPassword
    }

    private var trimmedRecovery: String { recoveryCode.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Turn-off proves the person's identity too; new recovery codes take a
    /// code only (R.2).
    var asksPassword: Bool { action == .turnOff }
    /// "Use a recovery code instead" exists for turn-off only (R.2).
    var allowsRecoveryCode: Bool { action == .turnOff }

    private var factor: String? {
        if useRecoveryCode && allowsRecoveryCode {
            let value = trimmedRecovery
            return value.count >= 6 && value.count <= 64 ? value : nil
        }
        return code.count == OTPCodeField.length ? code : nil
    }

    var canSubmit: Bool {
        (!asksPassword || (hasPassword && !password.isEmpty)) && factor != nil && !busy && outcome == nil
    }

    func toggleRecoveryCode() {
        guard !busy, allowsRecoveryCode else { return }
        useRecoveryCode.toggle()
        error = nil
    }

    func submit() async {
        guard canSubmit, let factor = self.factor else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            switch action {
            case .turnOff:
                let signedOut = try await api.disable(currentPassword: password, code: factor)
                finish(signedOut ? .signedOut : .turnedOff)
            case .regenerate:
                let codes = try await api.regenerateRecoveryCodes(code: factor)
                guard !codes.isEmpty else {
                    // A 2xx with no codes: the old set may already be gone
                    // (#579 review L-1). Nothing is resent.
                    self.error = TwoFactorErrorText.recoveryCodesUncertain
                    code = ""
                    return
                }
                acknowledged = false
                finish(.newCodes(codes))
            }
        } catch {
            guard let apiError = error as? APIError else {
                self.error = action == .regenerate ? TwoFactorErrorText.recoveryCodesUncertain : TwoFactorErrorText.uncertain
                return
            }
            if apiError.isCancellation { return }
            if action == .turnOff, apiError.code == "MFA_NOT_ENABLED" {
                // Already off (another device): the goal is reached.
                finish(.turnedOff)
                return
            }
            // Includes the uncertain outcomes: nothing is resent. Closing
            // reloads the real status.
            self.error = action == .regenerate
                ? TwoFactorErrorText.codeOnlyMessage(for: error)
                : TwoFactorErrorText.message(for: error)
            code = ""
        }
    }

    private func finish(_ result: Outcome) {
        password = ""
        code = ""
        recoveryCode = ""
        outcome = result
    }
}

/// M12. Owner rules R.1 (26 Dec 21:00): turning off your own two-factor signs
/// you out on all devices, so the screen says so before the person confirms
/// (Twenty's warning copy: `DeleteTwoFactorAuthenticationMethod.tsx:76-77`),
/// and [onSignedOut] runs on the server's `{signedOut: true}`. While the
/// organisation requires two-factor the card offers no way here, and the server
/// refuses anyway.
struct TurnOffTwoFactorView: View {
    private let api: TwoFactorAPI
    private let hasPassword: Bool
    private let onSignedOut: () -> Void
    private let onClose: () -> Void

    init(
        api: TwoFactorAPI,
        hasPassword: Bool,
        onSignedOut: @escaping () -> Void = {},
        onClose: @escaping () -> Void
    ) {
        self.api = api
        self.hasPassword = hasPassword
        self.onSignedOut = onSignedOut
        self.onClose = onClose
    }

    var body: some View {
        TwoFactorProofScreen(
            action: .turnOff,
            api: api,
            email: "",
            hasPassword: hasPassword,
            onSignedOut: onSignedOut,
            onClose: onClose
        )
    }
}

struct RegenerateCodesView: View {
    private let api: TwoFactorAPI
    private let email: String
    private let onClose: () -> Void

    init(api: TwoFactorAPI, email: String, onClose: @escaping () -> Void) {
        self.api = api
        self.email = email
        self.onClose = onClose
    }

    var body: some View {
        // R.2: no password is asked, so whether the account has one doesn't matter here.
        TwoFactorProofScreen(action: .regenerate, api: api, email: email, hasPassword: false, onClose: onClose)
    }
}

private struct TwoFactorProofScreen: View {
    @StateObject private var model: TwoFactorProofModel
    /// Next on the password keyboard moves to the code field: with the keyboard up, the floating action bar covers the
    /// code field, so it could not be tapped without scrolling first (ci-iphone run 40169603561).
    @State private var focusCode = false
    private let email: String
    private let onSignedOut: () -> Void
    private let onClose: () -> Void

    init(
        action: TwoFactorProofModel.Action,
        api: TwoFactorAPI,
        email: String,
        hasPassword: Bool,
        onSignedOut: @escaping () -> Void = {},
        onClose: @escaping () -> Void
    ) {
        _model = StateObject(wrappedValue: TwoFactorProofModel(action: action, api: api, hasPassword: hasPassword))
        self.email = email
        self.onSignedOut = onSignedOut
        self.onClose = onClose
    }

    private var turnOff: Bool { model.action == .turnOff }

    var body: some View {
        Group {
            switch model.outcome {
            case .newCodes(let codes)?:
                RecoveryCodesStep(
                    title: "Save your new recovery codes",
                    showSteps: false,
                    codes: codes,
                    email: email,
                    acknowledged: $model.acknowledged,
                    onDone: onClose
                )
                .sensitiveContentShield()
            case .turnedOff?, .signedOut?, .none:
                form
            }
        }
        .interactiveDismissDisabled(model.busy || model.outcome != nil)
        .onChange(of: model.outcome) { outcome in
            if outcome == .signedOut { onSignedOut() }
            if outcome == .turnedOff { onClose() }
        }
    }

    private var form: some View {
        SecurityScreen(title: "Security", onBack: onClose) {
            SecurityEmblem(systemImage: turnOff ? "lock" : "key")
            SecurityHeading(
                turnOff ? "Turn off two-factor authentication?" : "Get new recovery codes",
                message: turnOff
                    ? "Your password will be the only step needed to sign in."
                    : "Enter the current code from your authenticator app to replace your recovery codes."
            )
            if model.asksPassword {
                if model.hasPassword {
                    SecurityField("Current password", isError: model.error != nil) {
                        PasswordField(
                            placeholder: "Current password",
                            text: $model.password,
                            identifier: "proof.password",
                            submitLabel: model.useRecoveryCode ? .done : .next,
                            onSubmit: { if !model.useRecoveryCode { focusCode = true } }
                        )
                    }
                } else {
                    SecurityNotice(TwoFactorErrorText.ssoOnly)
                }
            }
            factorInput
            SecurityNotice(
                turnOff
                    ? "Your authenticator and recovery codes will stop working. You’ll be signed out on all devices."
                    : "All previous recovery codes will stop working. Save your new set.",
                kind: .warning
            )
            if let error = model.error {
                SecurityNotice(error, kind: .error, identifier: "proof.error")
            }
        } actions: {
            SecurityButton(
                turnOff ? "Turn off 2FA" : "Generate new codes",
                kind: turnOff ? .danger : .primary,
                isBusy: model.busy
            ) {
                Task { @MainActor in await model.submit() }
            }
            .disabled(!model.canSubmit)
            .accessibilityIdentifier("proof.submit")
            SecurityLinkButton("Cancel", action: onClose)
                .disabled(model.busy)
                .accessibilityIdentifier("proof.cancel")
        }
    }

    @ViewBuilder
    private var factorInput: some View {
        if model.useRecoveryCode {
            SecurityField("Recovery code") {
                TextField("XXXX-XXXX-XXXX-XXXX", text: $model.recoveryCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .font(.system(size: 15, weight: .medium, design: .monospaced))
                    .accessibilityLabel("Recovery code")
                    .accessibilityIdentifier("proof.recoveryCode")
            }
        } else {
            OTPCodeField(code: $model.code, isError: model.error != nil, identifier: "proof.code", requestFocus: $focusCode)
        }
        if model.allowsRecoveryCode {
            SecurityLinkButton(model.useRecoveryCode ? "Use an authenticator code instead" : "Use a recovery code instead") {
                model.toggleRecoveryCode()
            }
            .accessibilityIdentifier("proof.toggleRecovery")
        }
    }
}

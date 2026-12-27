import SwiftUI

/// What the verification screen needs from the session (a seam for tests).
@MainActor
protocol SecondFactorVerifying: AnyObject {
    var secondFactorChallenge: SecondFactorChallenge? { get }
    func verifySecondFactor(code: String, method: SecondFactorMethod) async -> SecondFactorVerifyResult
    func startSecondFactorEnrolment() async -> SecondFactorEnrolmentStartResult
    func confirmSecondFactorEnrolment(code: String) async -> SecondFactorEnrolmentConfirmResult
    func finishHeldSignIn() async -> SecondFactorVerifyResult
    func cancelSecondFactor() async
}

/// tw-be contract §7.4b lines (the same words on web and Android).
enum TwoFactorTurnedOffText {
    /// A 200 that signed in with an issued recovery code.
    static let signedIn = "Two-factor authentication was turned off for your account. Set it up again in Settings → Security."
    /// The 409 `enroll` that follows when the organisation requires it.
    static let setupNow = "Two-factor authentication was turned off for your account. Your organisation requires it, so set it up again now to finish signing in."
}

extension SessionCoordinator: SecondFactorVerifying {}

/// M7–M10: verify sign-in, invalid code, recovery code, start again.
/// Every number and state comes from the server's answer; nothing is
/// counted or timed here.
@MainActor
final class SecondFactorViewModel: ObservableObject {
    enum Mode: Equatable {
        case authenticator
        case recovery
    }

    /// Which screen of the sign-in is showing. The server's requirement
    /// picks the first one; nothing here skips a step.
    enum Stage: Equatable {
        /// M7–M9: enter a code (requirement `verify`).
        case verify
        /// Setup at sign-in (requirement `enroll`, owner 2026-12-26).
        case setupIntro
        case setupConnect(TwoFactorEnrolmentDetails)
        /// The one-time codes. The session is held in memory until Done.
        case setupCodes([String])
        /// §7.4b: signed in with an issued recovery code; two-factor is off.
        case turnedOff
        /// Done / Continue tapped: the codes have left the tree while the
        /// held session is stored and the account loads.
        case finishing
    }

    /// Why the sign-in must start again (the design's "Let’s start again").
    enum Ending: Equatable {
        case expired
        case locked
        case incomplete(String)
        /// The server ended the challenge for a stated reason (wrong step,
        /// already set up elsewhere). Its words.
        case ended(String)
    }

    enum InlineError: Equatable {
        case invalidCode(attemptsRemaining: Int?)
        case message(String)
    }

    @Published var mode: Mode = .authenticator
    @Published var code = ""
    @Published var recoveryCode = ""
    @Published private(set) var verifying = false
    @Published private(set) var error: InlineError?
    @Published private(set) var ending: Ending?
    @Published private(set) var stage: Stage
    @Published var setupCode = ""
    @Published var acknowledged = false
    /// §7.4b: setup follows an issued recovery code (literal `true` only).
    @Published private(set) var setupAfterReset: Bool

    let email: String
    private let session: SecondFactorVerifying
    private let announce: @MainActor (String) -> Void
    /// The authenticator code the server just refused: never auto-submitted
    /// again (only a deliberate tap re-sends it).
    private var lastRefusedCode: String?
    private var lastRefusedSetupCode: String?

    init(session: SecondFactorVerifying, announce: @escaping @MainActor (String) -> Void = { SecurityNotice.announce($0) }) {
        self.session = session
        self.announce = announce
        let challenge = session.secondFactorChallenge
        self.email = challenge?.email ?? ""
        self.stage = challenge?.requirement == .enrol ? .setupIntro : .verify
        self.setupAfterReset = challenge?.requirement == .enrol && challenge?.twoFactorTurnedOff == true
    }

    var canStartSetup: Bool { !verifying && ending == nil && stage == .setupIntro }

    var canConfirmSetup: Bool {
        guard !verifying, ending == nil, case .setupConnect = stage else { return false }
        return setupCode.count == OTPCodeField.length
    }

    /// Done is gated on the acknowledgement: the codes are shown once.
    var canFinishSetup: Bool {
        guard !verifying, ending == nil, case .setupCodes = stage else { return false }
        return acknowledged
    }

    var trimmedRecoveryCode: String { recoveryCode.trimmingCharacters(in: .whitespacesAndNewlines) }

    var canVerify: Bool {
        guard !verifying, ending == nil else { return false }
        switch mode {
        case .authenticator: return code.count == OTPCodeField.length
        case .recovery: return trimmedRecoveryCode.count >= 6 && trimmedRecoveryCode.count <= 64
        }
    }

    /// The design's error notice. "N tries left" only when the server sent N.
    var errorText: String? {
        switch error {
        case .none:
            return nil
        case .invalidCode(let remaining)?:
            let lead = mode == .recovery
                ? "That recovery code didn’t work. Check it and try again."
                : "That code didn’t work. Check your app and try again."
            guard let remaining else { return lead }
            return lead + " \(remaining) \(remaining == 1 ? "try" : "tries") left."
        case .message(let text)?:
            return text
        }
    }

    /// The six boxes turn red only for a refused code.
    var codeIsInvalid: Bool {
        if case .invalidCode? = error { return mode == .authenticator && stage == .verify }
        return false
    }

    /// The setup boxes turn red only for a refused first code.
    var codeIsInvalidInSetup: Bool {
        guard case .invalidCode? = error, case .setupConnect = stage else { return false }
        return true
    }

    /// Any edit after a refused first code clears the error.
    func setupCodeEdited() {
        if error != nil, setupCode != lastRefusedSetupCode { error = nil }
    }

    /// Called by the code field when the sixth digit lands (typed, pasted or
    /// autofilled). Submits once per distinct code.
    func codeCompleted() {
        guard mode == .authenticator, canVerify, code != lastRefusedCode else { return }
        Task { @MainActor in await self.verify() }
    }

    /// Any edit after a refusal clears the error (the boxes return to normal).
    func codeEdited() {
        if error != nil, code != lastRefusedCode { error = nil }
    }

    func switchMode(_ newMode: Mode) {
        guard mode != newMode, !verifying else { return }
        mode = newMode
        error = nil
        // Coming back to the boxes starts from an empty code.
        if newMode == .authenticator { code = "" }
    }

    func verify() async {
        guard canVerify else { return }
        let method: SecondFactorMethod = mode == .authenticator ? .authenticatorCode : .recoveryCode
        let submitted = mode == .authenticator ? code : trimmedRecoveryCode
        verifying = true
        error = nil
        let result = await session.verifySecondFactor(code: submitted, method: method)
        verifying = false
        switch result {
        case .signedIn, .ignored:
            break
        case .setupRequired:
            // §7.4b: the issued code reset the factor and the organisation
            // requires one. The NEW challenge can only enrol.
            code = ""
            recoveryCode = ""
            mode = .authenticator
            setupAfterReset = session.secondFactorChallenge?.twoFactorTurnedOff == true
            stage = .setupIntro
            announce(setupAfterReset ? TwoFactorTurnedOffText.setupNow : "Set up two-factor authentication to finish signing in.")
        case .twoFactorTurnedOff:
            code = ""
            recoveryCode = ""
            stage = .turnedOff
            announce(TwoFactorTurnedOffText.signedIn)
        case .failed(let failure):
            apply(failure, submitted: submitted)
        }
    }

    // MARK: Setup at sign-in

    func startSetup() async {
        guard canStartSetup else { return }
        verifying = true
        error = nil
        let result = await session.startSecondFactorEnrolment()
        verifying = false
        switch result {
        case .material(let otpauthUri, let manualKey):
            setupCode = ""
            stage = .setupConnect(TwoFactorEnrolmentDetails(TwoFactorEnrolmentMaterial(otpauthUri: otpauthUri, manualKey: manualKey)))
        case .failed(let failure):
            apply(failure, submitted: "")
        case .ignored:
            break
        }
    }

    func confirmSetupCode() async {
        guard canConfirmSetup else { return }
        let submitted = setupCode
        verifying = true
        error = nil
        let result = await session.confirmSecondFactorEnrolment(code: submitted)
        verifying = false
        switch result {
        case .recoveryCodes(let codes):
            setupCode = ""
            acknowledged = false
            stage = .setupCodes(codes)
        case .failed(let failure):
            if case .invalidCode = failure { lastRefusedSetupCode = submitted }
            apply(failure, submitted: "")
        case .ignored:
            break
        }
    }

    /// Done on the codes, or Continue on the turned-off notice. The codes
    /// leave the tree FIRST (`finishing`), then the held session is stored.
    func finishHeld() async {
        switch stage {
        case .setupCodes: guard canFinishSetup else { return }
        case .turnedOff: guard !verifying, ending == nil else { return }
        default: return
        }
        stage = .finishing
        acknowledged = false
        verifying = true
        let result = await session.finishHeldSignIn()
        verifying = false
        switch result {
        case .failed(let failure):
            apply(failure, submitted: "")
        case .signedIn, .ignored, .setupRequired, .twoFactorTurnedOff:
            break
        }
    }

    private func apply(_ failure: SecondFactorFailure, submitted: String) {
        switch failure {
        case .invalidCode(let remaining):
            if mode == .authenticator { lastRefusedCode = submitted }
            error = .invalidCode(attemptsRemaining: remaining)
        case .expired:
            ending = .expired
        case .locked:
            ending = .locked
        case .signInIncomplete(let message):
            ending = .incomplete(message)
        case .ended(let message):
            ending = .ended(message)
        case .rateLimited(let message), .connection(let message), .rejected(let message):
            error = .message(message)
        }
        // Nothing secret stays in memory once the sign-in must start again.
        if ending != nil {
            setupCode = ""
            acknowledged = false
            if case .setupCodes = stage { stage = .finishing }
            if case .setupConnect = stage { stage = .finishing }
        }
        if let errorText { announce("Error. " + errorText) }
        if ending != nil { announce("Your sign-in needs to start again.") }
    }

    /// Back is off while a code or the setup is with the server: the answer
    /// may carry a session, and leaving then would only turn it into one to
    /// revoke. (The coordinator still revokes a late one.)
    var canGoBack: Bool { !verifying }

    func backToSignIn() async {
        guard canGoBack else { return }
        await session.cancelSecondFactor()
    }
}

/// Routed by `RootView` while `session.phase == .secondFactor`.
struct SecondFactorView: View {
    @EnvironmentObject private var session: SessionCoordinator

    init() {}

    var body: some View {
        SecondFactorContent(session: session)
    }
}

private struct SecondFactorContent: View {
    @StateObject private var model: SecondFactorViewModel
    @State private var leaving = false
    @State private var openFailed = false
    @Environment(\.openURL) private var openURL

    init(session: SessionCoordinator) {
        _model = StateObject(wrappedValue: SecondFactorViewModel(session: session))
    }

    var body: some View {
        Group {
            if let ending = model.ending {
                startAgain(ending)
            } else {
                switch model.stage {
                case .verify:
                    if model.mode == .recovery { recovery } else { authenticator }
                case .setupIntro:
                    setupIntro
                case .setupConnect(let details):
                    setupConnect(details)
                        .sensitiveContentShield()
                case .setupCodes(let codes):
                    RecoveryCodesStep(
                        title: "Save your recovery codes",
                        showSteps: true,
                        codes: codes,
                        email: model.email,
                        acknowledged: $model.acknowledged,
                        onDone: { Task { @MainActor in await model.finishHeld() } }
                    )
                    .sensitiveContentShield()
                case .turnedOff:
                    turnedOff
                case .finishing:
                    finishing
                }
            }
        }
    }

    private func back() {
        guard !leaving, model.canGoBack else { return }
        leaving = true
        Task { @MainActor in await model.backToSignIn() }
    }

    // MARK: Setup at sign-in (requirement `enroll`)

    private var setupIntro: some View {
        SecurityScreen(title: "Set up 2FA", onBack: back) {
            SecurityEmblem(systemImage: "lock.shield")
            SecurityHeading("Set up two-factor authentication", message: "Your organisation requires a second step for this account. You’ll need an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password.")
            if model.setupAfterReset {
                SecurityNotice(TwoFactorTurnedOffText.setupNow, kind: .warning, identifier: "secondFactor.turnedOffSetupNow")
            }
            if !model.email.isEmpty {
                accountChip
            }
            if let text = model.errorText {
                SecurityNotice(text, kind: .error, identifier: "secondFactor.error")
            }
        } actions: {
            SecurityButton("Set up now", isBusy: model.verifying) {
                Task { @MainActor in await model.startSetup() }
            }
            .disabled(!model.canStartSetup)
            .accessibilityIdentifier("secondFactor.setupNow")
            SecurityLinkButton("Back to sign in", action: back)
                .disabled(!model.canGoBack)
                .accessibilityIdentifier("secondFactor.setupBack")
        }
    }

    private func setupConnect(_ details: TwoFactorEnrolmentDetails) -> some View {
        SecurityScreen(title: "Set up 2FA", onBack: back) {
            StepIndicator(current: 2)
            SecurityEmblem(systemImage: "iphone")
            SecurityHeading("Connect your authenticator", message: "Open an authenticator on this phone, or copy the setup key into your preferred app.")
            if let url = details.otpauthURL {
                SecurityButton("Open authenticator app", systemImage: "arrow.up.right", kind: .secondary) {
                    openAuthenticator(url)
                }
                .accessibilityIdentifier("secondFactor.openAuthenticator")
            }
            if openFailed {
                SecurityNotice("No authenticator app opened. Copy the setup key into your authenticator instead.")
            }
            SetupKeyBox(key: details.manualKey)
            if let account = details.accountName {
                Text("Account · \(account)").scheduleType(SecurityType.caption)
            }
            OTPCodeField(code: $model.setupCode, isError: model.codeIsInvalidInSetup, identifier: "secondFactor.setupCode")
                .onChange(of: model.setupCode) { _ in model.setupCodeEdited() }
            if let text = model.errorText {
                SecurityNotice(text, kind: .error, identifier: "secondFactor.error")
            }
        } actions: {
            SecurityButton("Confirm code", isBusy: model.verifying) {
                Task { @MainActor in await model.confirmSetupCode() }
            }
            .disabled(!model.canConfirmSetup)
            .accessibilityIdentifier("secondFactor.confirmSetup")
            SecurityLinkButton("Back to sign in", action: back)
                .disabled(!model.canGoBack)
                .accessibilityIdentifier("secondFactor.connectBack")
        }
    }

    private func openAuthenticator(_ url: URL) {
        // Only an `otpauth://totp/…` link parsed from the server's answer
        // (TwoFactorEnrolmentDetails) reaches here. It is never logged.
        openFailed = false
        openURL(url) { accepted in
            openFailed = !accepted
        }
    }

    // MARK: §7.4b, signed in with an issued recovery code

    private var turnedOff: some View {
        // Back drops (and revokes) the held session; only Continue signs in.
        SecurityScreen(title: "Verification", onBack: back) {
            SecurityEmblem(systemImage: "exclamationmark.shield")
            SecurityHeading("Two-factor authentication is off", message: TwoFactorTurnedOffText.signedIn)
        } actions: {
            SecurityButton("Continue", isBusy: model.verifying) {
                Task { @MainActor in await model.finishHeld() }
            }
            .accessibilityIdentifier("secondFactor.turnedOffContinue")
        }
    }

    private var finishing: some View {
        SecurityScreen(title: "Verification", showBack: false) {
            SecurityEmblem(systemImage: "checkmark.shield")
            SecurityHeading("Signing you in", message: "One moment…")
        } actions: {
            EmptyView()
        }
    }

    // MARK: M7 / M8

    private var authenticator: some View {
        SecurityScreen(title: "Verification", onBack: back) {
            SecurityEmblem(systemImage: "checkmark.shield")
            SecurityHeading("Verify your sign-in", message: "Open your authenticator app and enter the 6-digit code for Crewflow.")
            if !model.email.isEmpty {
                accountChip
            }
            OTPCodeField(
                code: $model.code,
                isError: model.codeIsInvalid,
                identifier: "secondFactor.code",
                autoFocus: true,
                onComplete: { model.codeCompleted() }
            )
            .onChange(of: model.code) { _ in model.codeEdited() }
            if let text = model.errorText {
                SecurityNotice(text, kind: .error, identifier: "secondFactor.error")
            }
        } actions: {
            SecurityButton("Verify", isBusy: model.verifying) {
                Task { @MainActor in await model.verify() }
            }
            .disabled(!model.canVerify)
            .accessibilityIdentifier("secondFactor.verify")
            SecurityLinkButton("Use a recovery code") { model.switchMode(.recovery) }
                .accessibilityIdentifier("secondFactor.useRecovery")
        }
    }

    // MARK: M9

    private var recovery: some View {
        SecurityScreen(title: "Verification", onBack: { model.switchMode(.authenticator) }) {
            SecurityEmblem(systemImage: "key")
            SecurityHeading("Use a recovery code", message: "Enter one of the codes you saved when you turned on two-factor authentication.")
            SecurityField("Recovery code", isError: model.errorText != nil) {
                TextField("XXXX-XXXX-XXXX-XXXX", text: $model.recoveryCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .submitLabel(.go)
                    .onSubmit { Task { @MainActor in await model.verify() } }
                    .font(.system(size: 15, weight: .medium, design: .monospaced))
                    .accessibilityLabel("Recovery code")
                    .accessibilityIdentifier("secondFactor.recoveryField")
            }
            SecurityNotice("Each code can only be used once.")
            if let text = model.errorText {
                SecurityNotice(text, kind: .error, identifier: "secondFactor.error")
            }
        } actions: {
            SecurityButton("Verify recovery code", isBusy: model.verifying) {
                Task { @MainActor in await model.verify() }
            }
            .disabled(!model.canVerify)
            .accessibilityIdentifier("secondFactor.verifyRecovery")
            SecurityLinkButton("Use an authenticator code instead") { model.switchMode(.authenticator) }
                .accessibilityIdentifier("secondFactor.useAuthenticator")
        }
    }

    // MARK: M10 (expired and locked, merged as designed)

    private func startAgain(_ ending: SecondFactorViewModel.Ending) -> some View {
        SecurityScreen(title: "Verification", onBack: back) {
            SecurityEmblem(systemImage: "arrow.clockwise")
            SecurityHeading("Let’s start again", message: Self.endingMessage(ending))
            SecurityNotice(Self.endingNotice(ending), kind: .warning)
        } actions: {
            SecurityButton("Back to sign in", isBusy: leaving, action: back)
                .accessibilityIdentifier("secondFactor.backToSignIn")
            Text("Lost your phone and codes?\nContact your workspace admin or Crewflow support.")
                .scheduleType(SecurityType.caption)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
    }

    static func endingMessage(_ ending: SecondFactorViewModel.Ending) -> String {
        switch ending {
        case .expired:
            return "Your verification session has expired. Sign in with your password again to continue."
        case .locked:
            return "There were too many incorrect codes. Sign in with your password again to continue."
        case .incomplete:
            return "Your code was accepted, but we couldn’t finish signing you in. Sign in with your password again to continue."
        case .ended:
            return "This sign-in can’t continue. Sign in with your password again to continue."
        }
    }

    static func endingNotice(_ ending: SecondFactorViewModel.Ending) -> String {
        switch ending {
        case .expired:
            // The TTL is server configuration and is not sent: no number.
            return "Verification sessions expire after a few minutes."
        case .locked:
            return "For your security, this sign-in was stopped after too many incorrect codes."
        case .incomplete(let message), .ended(let message):
            return message
        }
    }

    private var accountChip: some View {
        HStack(spacing: 8) {
            Text(String(model.email.prefix(1)).uppercased())
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(SecurityTokens.avatarText)
                .frame(width: 24, height: 24)
                .background(Circle().fill(SecurityTokens.avatar))
                .accessibilityHidden(true)
            Text(model.email)
                .scheduleType(SecurityType.caption)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Signing in as \(model.email)")
    }
}

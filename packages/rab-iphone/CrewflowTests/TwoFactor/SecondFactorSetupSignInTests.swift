import XCTest
@testable import Crewflow

// Owner decision 2026-12-26 (Twenty parity: Twenty's PROVISION_REQUIRED at
// sign-in, SignInUpTwoFactorAuthenticationProvision.tsx): `requirement:
// enroll` sets two-factor up during sign-in and stores NOTHING until the
// recovery codes are saved. Also tw-be contract §7.4b (an issued recovery
// code that turned two-factor off is never silent) and the lessons of the
// Android review (#501): a cancel moves the epoch on, a dropped server-issued
// session is revoked with its own tokens (refreshed once if its bearer has
// expired), the deep link never leaves the codes, Back never signs in.
// The network is the URLProtocol stub; production code calls the real routes.

private let enrolChallenge = #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"enroll","challengeToken":"challenge-enrol-1","challengeExpiresAt":"2026-12-26T12:05:00.000Z"}"#
private let verifyChallenge = #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"verify","challengeToken":"challenge-verify-1","challengeExpiresAt":"2026-12-26T12:05:00.000Z"}"#
private let material = #"{"otpauthUri":"otpauth://totp/Crewflow:sam.staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Crewflow","qrDataUrl":"data:image/png;base64,AA==","manualKey":"JBSW Y3DP EHPK 3PXP"}"#
private let codes = ["AAAA-BBBB-CCCC-DDDD", "EEEE-FFFF-GGGG-HHHH"]
private let confirmed = #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","mustResetPassword":false,"recoveryCodes":["AAAA-BBBB-CCCC-DDDD","EEEE-FFFF-GGGG-HHHH"]}"#
private let codeInvalid = #"{"statusCode":401,"code":"MFA_CODE_INVALID","message":"That code didn’t work. Check your authenticator app and try again.","attemptsRemaining":3}"#
private let wrongStep = #"{"statusCode":403,"code":"MFA_WRONG_STEP","message":"This sign-in needs two-factor setup first."}"#

@MainActor
final class SecondFactorSetupSignInTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }
    private var deviceStore: InMemorySecureStore!
    private var sessionStore: InMemorySecureStore!

    override func setUp() async throws {
        server.reset()
        deviceStore = InMemorySecureStore()
        sessionStore = InMemorySecureStore()
    }

    private func makeSession() -> (SessionCoordinator, TokenStore, BiometricStore) {
        let (client, tokens) = makeClient(store: sessionStore)
        let biometricStore = BiometricStore(store: deviceStore)
        let session = SessionCoordinator(
            api: client,
            tokens: tokens,
            biometricStore: biometricStore,
            pushDevice: PushDeviceIdentity(store: deviceStore),
            authenticator: FakeBiometrics(),
            now: { Date(timeIntervalSince1970: 1_800_000_000) }
        )
        return (session, tokens, biometricStore)
    }

    /// One backend for every case. Each route answers through its closure;
    /// `/auth/logout` and `/auth/refresh` default to 204 and 401.
    private func backend(
        login: String = enrolChallenge,
        enrolment: @escaping (URLRequest) -> StubResponse = { _ in .json(200, material) },
        confirm: @escaping (URLRequest) -> StubResponse = { _ in .json(200, confirmed) },
        verify: @escaping (URLRequest) -> StubResponse = { _ in .fixture("auth_login") },
        me: StubResponse = .fixture("auth_me_staff"),
        logout: @escaping (Int) -> StubResponse = { _ in .empty(204) },
        refresh: @escaping () -> StubResponse = { .json(401, #"{"statusCode":401}"#) }
    ) {
        let logoutCount = SetupCallCounter()
        server.setHandler { request in
            switch request.url!.path {
            case "/rest/v1/auth/login": return .json(409, login)
            case "/rest/v1/auth/mfa/challenge/enrolment": return enrolment(request)
            case "/rest/v1/auth/mfa/challenge/enrolment/confirm": return confirm(request)
            case "/rest/v1/auth/mfa/challenge/verify": return verify(request)
            case "/rest/v1/auth/mfa/challenge/cancel": return .empty(204)
            case "/rest/v1/auth/logout": return logout(logoutCount.next())
            case "/rest/v1/auth/refresh": return refresh()
            case "/rest/v1/auth/me": return me
            case "/rest/v1/auth/capabilities": return .fixture("auth_capabilities")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
    }

    private func signIn(_ session: SessionCoordinator) async throws {
        await session.start()
        let outcome = try await session.login(email: "sam.staff@example.com", password: "correct horse")
        XCTAssertEqual(outcome, .secondFactorRequired)
    }

    private func toHeldCodes(_ session: SessionCoordinator) async throws {
        try await signIn(session)
        guard case .material = await session.startSecondFactorEnrolment() else { return XCTFail("expected material") }
        let answer1 = await session.confirmSecondFactorEnrolment(code: "654 321")
        XCTAssertEqual(answer1, .recoveryCodes(codes))
        XCTAssertTrue(session.secondFactorSessionHeld)
    }

    private func assertNothingStored(_ tokens: TokenStore, _ biometricStore: BiometricStore, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertNil(tokens.accessToken(), file: file, line: line)
        XCTAssertNil(tokens.refreshToken(), file: file, line: line)
        XCTAssertNil(tokens.sessionUserId(), file: file, line: line)
        XCTAssertNil(biometricStore.rememberedAccount(), file: file, line: line)
    }

    private var logouts: [URLRequest] { server.requests(to: "/auth/logout") }

    // MARK: The flow

    func testSetupAtSignInStoresNothingUntilTheCodesAreSaved() async throws {
        backend()
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)
        XCTAssertEqual(session.secondFactorChallenge?.requirement, .enrol)

        let started = await session.startSecondFactorEnrolment()
        XCTAssertEqual(started, .material(otpauthUri: "otpauth://totp/Crewflow:sam.staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Crewflow", manualKey: "JBSW Y3DP EHPK 3PXP"))
        let enrolment = try XCTUnwrap(server.requests(to: "/auth/mfa/challenge/enrolment").first)
        XCTAssertEqual(enrolment.jsonBody?["challengeToken"] as? String, "challenge-enrol-1")
        XCTAssertNil(enrolment.bearer, "the challenge is not a session")
        assertNothingStored(tokens, biometricStore)

        let result = await session.confirmSecondFactorEnrolment(code: "654 321")
        XCTAssertEqual(result, .recoveryCodes(codes))
        let confirm = try XCTUnwrap(server.requests(to: "/auth/mfa/challenge/enrolment/confirm").first)
        XCTAssertEqual(confirm.jsonBody?["challengeToken"] as? String, "challenge-enrol-1")
        XCTAssertEqual(confirm.jsonBody?["code"] as? String, "654321")
        XCTAssertTrue(session.secondFactorSessionHeld)
        XCTAssertEqual(session.phase, .secondFactor, "the codes screen stays until Done")
        assertNothingStored(tokens, biometricStore)
        XCTAssertEqual(server.requests(to: "/auth/me").count, 0)

        let finished = await session.finishHeldSignIn()
        XCTAssertEqual(finished, .signedIn)
        XCTAssertEqual(tokens.accessToken(), "access-token-1")
        XCTAssertEqual(tokens.refreshToken(), "refresh-token-1")
        XCTAssertEqual(session.phase, .authenticated)
        XCTAssertFalse(session.secondFactorSessionHeld)
        XCTAssertTrue(logouts.isEmpty)
        for request in server.requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Client-Capabilities"), "mfa-verify,mfa-enrol", request.url?.path ?? "")
        }
    }

    func testAWrongFirstCodeKeepsTheStep() async throws {
        let confirms = SetupCallCounter()
        backend(confirm: { _ in confirms.next() == 1 ? .json(401, codeInvalid) : .json(200, confirmed) })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)
        _ = await session.startSecondFactorEnrolment()

        let answer2 = await session.confirmSecondFactorEnrolment(code: "111111")
        XCTAssertEqual(answer2, .failed(.invalidCode(attemptsRemaining: 3)))
        XCTAssertFalse(session.secondFactorSessionHeld)
        assertNothingStored(tokens, biometricStore)
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 0, "a wrong code is never a session rejection")

        let answer3 = await session.confirmSecondFactorEnrolment(code: "654321")
        XCTAssertEqual(answer3, .recoveryCodes(codes))
    }

    func testWrongStepEndsTheChallengeWithTheServersWords() async throws {
        backend(enrolment: { _ in .json(403, wrongStep) })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let answer4 = await session.startSecondFactorEnrolment()
        XCTAssertEqual(answer4, .failed(.ended(message: "This sign-in needs two-factor setup first.")))
        let answer5 = await session.confirmSecondFactorEnrolment(code: "654321")
        XCTAssertEqual(answer5, .ignored, "the challenge is spent")
        assertNothingStored(tokens, biometricStore)
    }

    func testClientUpdateRequiredStillStoresNothing() async throws {
        backend(login: #"{"statusCode":409,"code":"CLIENT_UPDATE_REQUIRED","message":"Update Crewflow to sign in."}"#)
        let (session, tokens, biometricStore) = makeSession()
        await session.start()

        let outcome = try await session.login(email: "sam.staff@example.com", password: "correct horse")

        guard case .updateRequired = outcome else { return XCTFail("expected updateRequired, got \(outcome)") }
        XCTAssertEqual(session.phase, .unauthenticated)
        XCTAssertEqual(server.requests(to: "/auth/login").first?.value(forHTTPHeaderField: "X-Client-Capabilities"), "mfa-verify,mfa-enrol")
        assertNothingStored(tokens, biometricStore)
    }

    // MARK: Fail closed (Android review L5)

    func testMalformedConfirmAnswersFailClosedAndRevokeWhatTheyCarried() async throws {
        let cases: [(name: String, body: String, revokedWith: String?, refreshInBody: String?)] = [
            ("no codes", #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1"}"#, "Bearer access-token-1", "refresh-token-1"),
            ("empty codes", #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","recoveryCodes":[]}"#, "Bearer access-token-1", "refresh-token-1"),
            ("an empty code", #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","recoveryCodes":["AAAA-BBBB-CCCC-DDDD"," "]}"#, "Bearer access-token-1", "refresh-token-1"),
            ("a code that is not a string", #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","recoveryCodes":["AAAA-BBBB-CCCC-DDDD",7]}"#, "Bearer access-token-1", "refresh-token-1"),
            ("no refresh token", #"{"accessToken":"access-token-1","recoveryCodes":["AAAA-BBBB-CCCC-DDDD"]}"#, "Bearer access-token-1", nil),
            ("no tokens at all", #"{"recoveryCodes":["AAAA-BBBB-CCCC-DDDD"]}"#, nil, nil),
        ]
        for item in cases {
            server.reset()
            sessionStore = InMemorySecureStore()
            deviceStore = InMemorySecureStore()
            backend(confirm: { _ in .json(200, item.body) })
            let (session, tokens, biometricStore) = makeSession()
            try await signIn(session)
            _ = await session.startSecondFactorEnrolment()

            let result = await session.confirmSecondFactorEnrolment(code: "654321")

            guard case .failed(let failure) = result, failure.endsChallenge else {
                XCTFail("\(item.name): expected a failure that ends the challenge, got \(result)")
                continue
            }
            XCTAssertFalse(session.secondFactorSessionHeld, item.name)
            assertNothingStored(tokens, biometricStore)
            if let bearer = item.revokedWith {
                XCTAssertEqual(logouts.count, 1, item.name)
                XCTAssertEqual(logouts.first?.bearer, bearer, item.name)
                XCTAssertEqual(logouts.first?.jsonBody?["refreshToken"] as? String, item.refreshInBody, item.name)
            } else {
                XCTAssertTrue(logouts.isEmpty, item.name)
            }
        }
    }

    func testAVerifyAnswerWithoutARefreshTokenIsNeverStoredAndIsRevoked() async throws {
        backend(login: verifyChallenge, verify: { _ in .json(200, #"{"accessToken":"access-token-1"}"#) })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let result = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)

        guard case .failed(.signInIncomplete) = result else { return XCTFail("expected signInIncomplete, got \(result)") }
        assertNothingStored(tokens, biometricStore)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
        XCTAssertNil(logouts.first?.jsonBody?["refreshToken"])
    }

    // MARK: A dropped held session is revoked (Android review L1/L2)

    func testBackOnTheCodesRevokesTheHeldSessionAndMovesTheEpochOn() async throws {
        backend()
        let (session, tokens, biometricStore) = makeSession()
        try await toHeldCodes(session)
        let before = session.epoch

        await session.cancelSecondFactor()

        XCTAssertGreaterThan(session.epoch, before)
        XCTAssertFalse(session.secondFactorSessionHeld)
        XCTAssertEqual(session.phase, .unauthenticated)
        XCTAssertEqual(logouts.count, 1)
        XCTAssertEqual(logouts.first?.bearer, "Bearer access-token-1")
        XCTAssertEqual(logouts.first?.jsonBody?["refreshToken"] as? String, "refresh-token-1")
        XCTAssertEqual(server.requests(to: "/auth/mfa/challenge/cancel").count, 0, "the challenge was already spent")
        assertNothingStored(tokens, biometricStore)
        let answer6 = await session.finishHeldSignIn()
        XCTAssertEqual(answer6, .ignored)
    }

    func testLogoutDuringAHeldSessionRevokesItOnce() async throws {
        backend()
        let (session, tokens, biometricStore) = makeSession()
        try await toHeldCodes(session)

        await session.logout()

        XCTAssertFalse(session.secondFactorSessionHeld)
        XCTAssertEqual(logouts.count, 1)
        XCTAssertEqual(logouts.first?.bearer, "Bearer access-token-1")
        assertNothingStored(tokens, biometricStore)
    }

    func testIdentityFailureAfterDoneRevokesTheSession() async throws {
        backend(me: .json(500, #"{"message":"Internal server error"}"#))
        let (session, tokens, _) = makeSession()
        try await toHeldCodes(session)

        let result = await session.finishHeldSignIn()

        guard case .failed(.signInIncomplete) = result else { return XCTFail("expected signInIncomplete, got \(result)") }
        XCTAssertNil(tokens.accessToken())
        XCTAssertNil(tokens.refreshToken())
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
    }

    func testAConfirmAnswerThatLandsAfterACancelIsRevokedNeverHeld() async throws {
        let arrived = expectation(description: "confirm reached the server")
        let release = DispatchSemaphore(value: 0)
        backend(confirm: { _ in
            arrived.fulfill()
            _ = release.wait(timeout: .now() + 5)
            return .json(200, confirmed)
        })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)
        _ = await session.startSecondFactorEnrolment()

        let inFlight = Task { await session.confirmSecondFactorEnrolment(code: "654321") }
        await fulfillment(of: [arrived], timeout: 2)
        await session.cancelSecondFactor()
        release.signal()
        let result = await inFlight.value

        XCTAssertEqual(result, .ignored)
        XCTAssertFalse(session.secondFactorSessionHeld)
        XCTAssertEqual(session.phase, .unauthenticated)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
        assertNothingStored(tokens, biometricStore)
    }

    func testAVerifyAnswerThatLandsAfterACancelIsRevokedNeverStored() async throws {
        for turnedOff in [false, true] {
            server.reset()
            sessionStore = InMemorySecureStore()
            deviceStore = InMemorySecureStore()
            let arrived = expectation(description: "verify reached the server")
            let release = DispatchSemaphore(value: 0)
            let body = turnedOff
                ? #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","twoFactorTurnedOff":true}"#
                : #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1"}"#
            backend(login: verifyChallenge, verify: { _ in
                arrived.fulfill()
                _ = release.wait(timeout: .now() + 5)
                return .json(200, body)
            })
            let (session, tokens, biometricStore) = makeSession()
            try await signIn(session)

            let inFlight = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
            await fulfillment(of: [arrived], timeout: 2)
            await session.cancelSecondFactor()
            release.signal()

            let answer7 = await inFlight.value
            XCTAssertEqual(answer7, .ignored, "twoFactorTurnedOff: \(turnedOff)")
            XCTAssertFalse(session.secondFactorSessionHeld)
            XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
            assertNothingStored(tokens, biometricStore)
        }
    }

    // MARK: An expired bearer (Android re-review N1)

    func testAnExpiredBearerIsRefreshedOnceInMemoryThenLoggedOut() async throws {
        backend(logout: { n in n == 1 ? .json(401, #"{"statusCode":401}"#) : .empty(204) }, refresh: { .fixture("auth_refresh") })
        let (session, tokens, biometricStore) = makeSession()
        try await toHeldCodes(session)

        await session.cancelSecondFactor()

        let refreshes = server.requests(to: "/auth/refresh")
        XCTAssertEqual(refreshes.count, 1)
        XCTAssertEqual(refreshes.first?.jsonBody?["refreshToken"] as? String, "refresh-token-1")
        XCTAssertNil(refreshes.first?.bearer)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1", "Bearer access-token-2"])
        XCTAssertEqual(logouts.last?.jsonBody?["refreshToken"] as? String, "refresh-token-2")
        assertNothingStored(tokens, biometricStore)
    }

    func testARefusedRefreshEndsTheRevokeThere() async throws {
        backend(logout: { _ in .json(401, #"{"statusCode":401}"#) })
        let (session, tokens, biometricStore) = makeSession()
        try await toHeldCodes(session)

        await session.cancelSecondFactor()

        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 1)
        XCTAssertEqual(logouts.count, 1)
        assertNothingStored(tokens, biometricStore)
    }

    func testALogoutThatSucceedsNeverRefreshes() async throws {
        backend()
        let (session, _, _) = makeSession()
        try await toHeldCodes(session)
        await session.cancelSecondFactor()
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 0)
        XCTAssertEqual(logouts.count, 1)
    }

    // MARK: The deep link (Android review L3)

    func testTheLoginDeepLinkNeverLeavesTheCodes() async throws {
        backend()
        let (session, tokens, biometricStore) = makeSession()
        try await toHeldCodes(session)

        session.handleOpenURL(URL(string: "rab://login")!)

        XCTAssertEqual(session.phase, .secondFactor)
        XCTAssertTrue(session.secondFactorSessionHeld)
        XCTAssertTrue(logouts.isEmpty)
        assertNothingStored(tokens, biometricStore)
        let answer8 = await session.finishHeldSignIn()
        XCTAssertEqual(answer8, .signedIn)
    }

    // MARK: tw-be contract §7.4b

    func testAnIssuedCodeThatTurnedTwoFactorOffHoldsTheSessionUntilContinue() async throws {
        backend(login: verifyChallenge, verify: { _ in .json(200, #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","twoFactorTurnedOff":true}"#) })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let answer9 = await session.verifySecondFactor(code: "ISSU-EDCO-DE00-0009", method: .recoveryCode)
        XCTAssertEqual(answer9, .twoFactorTurnedOff)
        XCTAssertTrue(session.secondFactorSessionHeld)
        XCTAssertEqual(session.phase, .secondFactor)
        assertNothingStored(tokens, biometricStore)

        let answer10 = await session.finishHeldSignIn()
        XCTAssertEqual(answer10, .signedIn)
        XCTAssertEqual(tokens.accessToken(), "access-token-1")
    }

    func testOnlyALiteralTrueTurnsTwoFactorOff() async throws {
        backend(login: verifyChallenge, verify: { _ in .json(200, #"{"accessToken":"access-token-1","refreshToken":"refresh-token-1","twoFactorTurnedOff":"true"}"#) })
        let (session, tokens, _) = makeSession()
        try await signIn(session)
        let answer11 = await session.verifySecondFactor(code: "ISSU-EDCO-DE00-0009", method: .recoveryCode)
        XCTAssertEqual(answer11, .signedIn)
        XCTAssertEqual(tokens.accessToken(), "access-token-1")
    }

    func testAnEnrolChallengeAfterAnIssuedCodeOpensSetup() async throws {
        backend(login: verifyChallenge, verify: { _ in
            .json(409, #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"enroll","challengeToken":"challenge-enrol-2","twoFactorTurnedOff":true}"#)
        })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let answer12 = await session.verifySecondFactor(code: "ISSU-EDCO-DE00-0009", method: .recoveryCode)
        XCTAssertEqual(answer12, .setupRequired)
        XCTAssertEqual(session.secondFactorChallenge?.requirement, .enrol)
        XCTAssertEqual(session.secondFactorChallenge?.twoFactorTurnedOff, true)
        assertNothingStored(tokens, biometricStore)

        _ = await session.startSecondFactorEnrolment()
        XCTAssertEqual(server.requests(to: "/auth/mfa/challenge/enrolment").first?.jsonBody?["challengeToken"] as? String, "challenge-enrol-2", "the NEW challenge")
    }

    func testA409EnrolWithoutATokenFailsClosed() async throws {
        backend(login: verifyChallenge, verify: { _ in
            .json(409, #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"enroll"}"#)
        })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)
        let answer = await session.verifySecondFactor(code: "ISSU-EDCO-DE00-0009", method: .recoveryCode)
        XCTAssertEqual(answer, .failed(.expired))
        let again = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)
        XCTAssertEqual(again, .ignored, "the spent challenge is never retried")
        assertNothingStored(tokens, biometricStore)
    }

    func testA409AfterVerifyThatIsNotEnrolFailsClosed() async throws {
        backend(login: verifyChallenge, verify: { _ in
            .json(409, #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"verify","challengeToken":"challenge-again"}"#)
        })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)
        let answer13 = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)
        XCTAssertEqual(answer13, .failed(.expired))
        assertNothingStored(tokens, biometricStore)
    }

    // MARK: #505 review M1: a direct verify never drops an unrevoked session

    /// `/auth/login` answers `logins` in turn (the last repeats); the first
    /// `/auth/me` blocks until `release` when `blockFirstMe` is set.
    private func directBackend(
        logins: [StubResponse],
        verify: @escaping () -> StubResponse = { .fixture("auth_login") },
        me: @escaping (Int) -> StubResponse = { _ in .fixture("auth_me_staff") },
        meArrived: XCTestExpectation? = nil,
        release: DispatchSemaphore? = nil,
        refresh: @escaping () -> StubResponse = { .json(401, #"{"statusCode":401}"#) }
    ) {
        let loginCount = SetupCallCounter()
        let meCount = SetupCallCounter()
        server.setHandler { request in
            switch request.url!.path {
            case "/rest/v1/auth/login":
                let n = loginCount.next()
                return logins[min(n, logins.count) - 1]
            case "/rest/v1/auth/mfa/challenge/verify": return verify()
            case "/rest/v1/auth/mfa/challenge/cancel": return .empty(204)
            case "/rest/v1/auth/logout": return .empty(204)
            case "/rest/v1/auth/refresh": return refresh()
            case "/rest/v1/auth/me":
                let n = meCount.next()
                if n == 1, let release {
                    meArrived?.fulfill()
                    _ = release.wait(timeout: .now() + 5)
                }
                return me(n)
            case "/rest/v1/auth/capabilities": return .fixture("auth_capabilities")
            default: return .json(404, #"{"message":"Not found."}"#)
            }
        }
    }

    func testBackWhileTheAccountLoadsAfterVerifyRevokesThatSessionAndStoresNothing() async throws {
        // Without the epoch bump in cancelSecondFactor this signs in (the
        // account load only checks the epoch), so it pins the bump itself.
        let arrived = expectation(description: "/auth/me reached the server")
        let release = DispatchSemaphore(value: 0)
        directBackend(logins: [.json(409, verifyChallenge)], meArrived: arrived, release: release)
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let inFlight = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
        await fulfillment(of: [arrived], timeout: 2)
        await session.cancelSecondFactor()
        release.signal()
        let result = await inFlight.value

        XCTAssertEqual(result, .ignored)
        XCTAssertNil(session.user)
        XCTAssertEqual(session.phase, .unauthenticated)
        XCTAssertFalse(session.canAccessAuthenticatedUI)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
        XCTAssertEqual(logouts.first?.jsonBody?["refreshToken"] as? String, "refresh-token-1")
        assertNothingStored(tokens, biometricStore)
    }

    func testAnAccountLoadFailureAfterADirectVerifyRevokesThatSession() async throws {
        directBackend(logins: [.json(409, verifyChallenge)], me: { _ in .json(500, #"{"message":"Internal server error"}"#) })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let result = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)

        guard case .failed(.signInIncomplete) = result else { return XCTFail("expected signInIncomplete, got \(result)") }
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
        assertNothingStored(tokens, biometricStore)
    }

    func testALateAccountLoadNeverWipesANewerSignInsTokens() async throws {
        let arrived = expectation(description: "the first /auth/me reached the server")
        let release = DispatchSemaphore(value: 0)
        let newer = #"{"accessToken":"access-token-B","refreshToken":"refresh-token-B","mustResetPassword":false}"#
        directBackend(logins: [.json(409, verifyChallenge), .json(200, newer)], meArrived: arrived, release: release)
        let (session, tokens, _) = makeSession()
        try await signIn(session)

        let old = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
        await fulfillment(of: [arrived], timeout: 2)
        await session.cancelSecondFactor()
        let again = try await session.login(email: "sam.staff@example.com", password: "correct horse")
        XCTAssertEqual(again, .signedIn)
        XCTAssertEqual(tokens.accessToken(), "access-token-B")
        release.signal()
        let oldResult = await old.value

        XCTAssertEqual(oldResult, .ignored)
        XCTAssertEqual(tokens.accessToken(), "access-token-B", "the newer sign-in's tokens survive")
        XCTAssertEqual(tokens.refreshToken(), "refresh-token-B")
        XCTAssertEqual(session.phase, .authenticated)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"], "only the dropped session is revoked")
    }

    // MARK: Focused re-review of #505/#501

    /// Item 1: a 401 on `/auth/me` refreshes and rewrites the pair under the
    /// same attempt, so comparing token values would keep the new, live pair.
    func testARefreshDuringTheAccountLoadNeverLeavesTokensAfterAFailedSignIn() async throws {
        directBackend(
            logins: [.json(409, verifyChallenge)],
            me: { n in n == 1 ? .json(401, #"{"statusCode":401}"#) : .json(500, #"{"message":"Internal server error"}"#) },
            refresh: { .fixture("auth_refresh") }
        )
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let result = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)

        guard case .failed = result else { return XCTFail("expected a failure, got \(result)") }
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 1, "the pair really was rewritten")
        XCTAssertEqual(server.requests(to: "/auth/me").count, 2)
        assertNothingStored(tokens, biometricStore)
        XCTAssertFalse(logouts.isEmpty, "the dropped session is revoked")
    }

    /// Item 3: the catch-branch guard. A late OLD `/auth/me` that fails after
    /// a newer sign-in stored its own tokens leaves those tokens alone.
    func testALateFailedAccountLoadNeverWipesANewerSignInsTokens() async throws {
        let arrived = expectation(description: "the first /auth/me reached the server")
        let release = DispatchSemaphore(value: 0)
        let newer = #"{"accessToken":"access-token-B","refreshToken":"refresh-token-B","mustResetPassword":false}"#
        directBackend(
            logins: [.json(409, verifyChallenge), .json(200, newer)],
            me: { n in n == 1 ? .json(500, #"{"message":"Internal server error"}"#) : .fixture("auth_me_staff") },
            meArrived: arrived,
            release: release
        )
        let (session, tokens, _) = makeSession()
        try await signIn(session)

        let old = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
        await fulfillment(of: [arrived], timeout: 2)
        await session.cancelSecondFactor()
        let again = try await session.login(email: "sam.staff@example.com", password: "correct horse")
        XCTAssertEqual(again, .signedIn)
        release.signal()
        _ = await old.value

        XCTAssertEqual(tokens.accessToken(), "access-token-B", "the newer sign-in's tokens survive")
        XCTAssertEqual(tokens.refreshToken(), "refresh-token-B")
        XCTAssertEqual(session.phase, .authenticated)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"], "only the dropped session is revoked")
    }

    /// Item 3: the old-expiry case on verify. An earlier stored session ending
    /// in the background while a code is with the server never drops the answer.
    func testAnOldSessionsExpiryDuringVerifyStillSignsIn() async throws {
        let arrived = expectation(description: "verify reached the server")
        let release = DispatchSemaphore(value: 0)
        backend(login: verifyChallenge, verify: { _ in
            arrived.fulfill()
            _ = release.wait(timeout: .now() + 5)
            return .fixture("auth_login")
        })
        let (session, tokens, _) = makeSession()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        try await signIn(session)

        let inFlight = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
        await fulfillment(of: [arrived], timeout: 2)
        await session.api.endSession() // e.g. the OLD session's refresh was rejected in the background
        release.signal()
        let result = await inFlight.value

        XCTAssertEqual(result, .signedIn, "never silence: the answer is kept")
        XCTAssertEqual(tokens.accessToken(), "access-token-1")
        XCTAssertEqual(session.phase, .authenticated)
    }

    /// Item 2: the two pre-session answers carry the challenge token only,
    /// never the stored account's bearer.
    func testVerifyAndConfirmNeverCarryTheStoredBearer() async throws {
        backend(login: verifyChallenge)
        let (session, tokens, _) = makeSession()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        try await signIn(session)
        _ = await session.verifySecondFactor(code: "123456", method: .authenticatorCode)
        let verify = try XCTUnwrap(server.requests(to: "/auth/mfa/challenge/verify").first)
        XCTAssertNil(verify.bearer)

        server.reset()
        sessionStore = InMemorySecureStore()
        backend()
        let (setup, setupTokens, _) = makeSession()
        try setupTokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        try await toHeldCodes(setup)
        let confirm = try XCTUnwrap(server.requests(to: "/auth/mfa/challenge/enrolment/confirm").first)
        XCTAssertNil(confirm.bearer)
    }

    // MARK: #505 review L2: an old session's expiry never loses a new answer

    func testAnOldSessionsExpiryDuringConfirmStillHoldsTheCodes() async throws {
        let arrived = expectation(description: "confirm reached the server")
        let release = DispatchSemaphore(value: 0)
        backend(confirm: { _ in
            arrived.fulfill()
            _ = release.wait(timeout: .now() + 5)
            return .json(200, confirmed)
        })
        let (session, tokens, _) = makeSession()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        try await signIn(session)
        XCTAssertEqual(session.phase, .secondFactor)
        _ = await session.startSecondFactorEnrolment()

        let inFlight = Task { await session.confirmSecondFactorEnrolment(code: "654321") }
        await fulfillment(of: [arrived], timeout: 2)
        await session.api.endSession() // e.g. the OLD session's refresh was rejected in the background
        release.signal()
        let result = await inFlight.value

        XCTAssertEqual(result, .recoveryCodes(codes), "never silence: the codes are held")
        XCTAssertTrue(session.secondFactorSessionHeld)
    }

    // MARK: #505 review L3: a different stored session is never touched

    func testDroppingAHeldSessionNeverTouchesADifferentStoredSession() async throws {
        backend(logout: { n in n == 1 ? .json(401, #"{"statusCode":401}"#) : .empty(204) }, refresh: { .fixture("auth_refresh") })
        let (session, tokens, _) = makeSession()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        try await toHeldCodes(session)

        await session.cancelSecondFactor()

        XCTAssertEqual(session.phase, .reauthRequired)
        XCTAssertEqual(tokens.accessToken(), "stored-access")
        XCTAssertEqual(tokens.refreshToken(), "stored-refresh")
        let revokeTraffic = logouts + server.requests(to: "/auth/refresh")
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1", "Bearer access-token-2"])
        XCTAssertEqual(server.requests(to: "/auth/refresh").map { $0.jsonBody?["refreshToken"] as? String }, ["refresh-token-1"])
        for request in revokeTraffic {
            XCTAssertNotEqual(request.bearer, "Bearer stored-access")
            XCTAssertNotEqual(request.jsonBody?["refreshToken"] as? String, "stored-refresh")
        }
    }

    func testAnOldVerifyAnswerAfterBackAndANewChallengeIsRevokedAndLeavesTheNewOne() async throws {
        let arrived = expectation(description: "the first verify reached the server")
        let release = DispatchSemaphore(value: 0)
        let verifies = SetupCallCounter()
        let second = #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","requirement":"verify","challengeToken":"challenge-verify-2"}"#
        directBackend(logins: [.json(409, verifyChallenge), .json(409, second)], verify: {
            if verifies.next() == 1 {
                arrived.fulfill()
                _ = release.wait(timeout: .now() + 5)
            }
            return .fixture("auth_login")
        })
        let (session, tokens, biometricStore) = makeSession()
        try await signIn(session)

        let old = Task { await session.verifySecondFactor(code: "123456", method: .authenticatorCode) }
        await fulfillment(of: [arrived], timeout: 2)
        await session.cancelSecondFactor()
        let again = try await session.login(email: "sam.staff@example.com", password: "correct horse")
        XCTAssertEqual(again, .secondFactorRequired)
        release.signal()
        let oldResult = await old.value

        XCTAssertEqual(oldResult, .ignored)
        XCTAssertEqual(session.phase, .secondFactor, "the new challenge stays")
        XCTAssertNotNil(session.secondFactorChallenge)
        XCTAssertFalse(session.secondFactorSessionHeld)
        XCTAssertEqual(logouts.map(\.bearer), ["Bearer access-token-1"])
        assertNothingStored(tokens, biometricStore)
    }

    // MARK: #505 review info

    func testAChallengeWithoutARequirementFailsClosed() async throws {
        backend(login: #"{"statusCode":409,"code":"SECOND_FACTOR_REQUIRED","challengeToken":"challenge-x"}"#)
        let (session, tokens, biometricStore) = makeSession()
        await session.start()

        let outcome = try await session.login(email: "sam.staff@example.com", password: "correct horse")

        guard case .unsupportedChallenge = outcome else { return XCTFail("expected unsupportedChallenge, got \(outcome)") }
        XCTAssertEqual(server.requests(to: "/auth/mfa/challenge/cancel").first?.jsonBody?["challengeToken"] as? String, "challenge-x")
        XCTAssertNil(session.secondFactorChallenge)
        assertNothingStored(tokens, biometricStore)
    }

    func testLogoutWipesTheKeychainBeforeTheHeldRevokeWaits() async throws {
        let arrived = expectation(description: "the held revoke reached the server")
        let release = DispatchSemaphore(value: 0)
        let (session, tokens, _) = makeSession()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        backend()
        try await toHeldCodes(session)
        server.setHandler { request in
            if request.url!.path == "/rest/v1/auth/logout", request.bearer == "Bearer access-token-1" {
                arrived.fulfill()
                _ = release.wait(timeout: .now() + 5)
            }
            return .empty(204)
        }

        let loggingOut = Task { await session.logout() }
        await fulfillment(of: [arrived], timeout: 2)
        XCTAssertNil(tokens.accessToken(), "wiped before the held revoke's network wait")
        XCTAssertNil(tokens.refreshToken())
        release.signal()
        await loggingOut.value
        XCTAssertEqual(session.phase, .unauthenticated)
    }

}

/// Thread-safe call counter for the stub handler (it runs off the main actor).
private final class SetupCallCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }
}

// MARK: - The screen's model

@MainActor
private final class FakeSetupSession: SecondFactorVerifying {
    var secondFactorChallenge: SecondFactorChallenge?
    var verifyResults: [SecondFactorVerifyResult] = []
    var startResults: [SecondFactorEnrolmentStartResult] = []
    var confirmResults: [SecondFactorEnrolmentConfirmResult] = []
    var finishResults: [SecondFactorVerifyResult] = []
    var onFinish: (() -> Void)?
    private(set) var finishes = 0
    private(set) var cancels = 0

    init(_ challenge: SecondFactorChallenge) {
        secondFactorChallenge = challenge
    }

    var verifyGate: Latch?

    func verifySecondFactor(code: String, method: SecondFactorMethod) async -> SecondFactorVerifyResult {
        if let verifyGate { await verifyGate.wait() }
        return verifyResults.isEmpty ? .ignored : verifyResults.removeFirst()
    }

    func startSecondFactorEnrolment() async -> SecondFactorEnrolmentStartResult {
        startResults.isEmpty ? .ignored : startResults.removeFirst()
    }

    func confirmSecondFactorEnrolment(code: String) async -> SecondFactorEnrolmentConfirmResult {
        confirmResults.isEmpty ? .ignored : confirmResults.removeFirst()
    }

    func finishHeldSignIn() async -> SecondFactorVerifyResult {
        finishes += 1
        onFinish?()
        return finishResults.isEmpty ? .ignored : finishResults.removeFirst()
    }

    func cancelSecondFactor() async { cancels += 1 }
}

@MainActor
final class SecondFactorSetupViewModelTests: XCTestCase {
    private let enrol = SecondFactorChallenge(token: "t", expiresAt: nil, email: "sam.staff@example.com", requirement: .enrol)
    private let verify = SecondFactorChallenge(token: "t", expiresAt: nil, email: "sam.staff@example.com")
    private let materialResult = SecondFactorEnrolmentStartResult.material(otpauthUri: "otpauth://totp/Crewflow:sam.staff%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Crewflow", manualKey: "JBSW Y3DP EHPK 3PXP")

    func testTheServersRequirementPicksTheFirstScreen() {
        XCTAssertEqual(SecondFactorViewModel(session: FakeSetupSession(enrol), announce: { _ in }).stage, .setupIntro)
        XCTAssertEqual(SecondFactorViewModel(session: FakeSetupSession(verify), announce: { _ in }).stage, .verify)
        XCTAssertFalse(SecondFactorViewModel(session: FakeSetupSession(enrol), announce: { _ in }).setupAfterReset)
        let reset = SecondFactorChallenge(token: "t", expiresAt: nil, email: "e", requirement: .enrol, twoFactorTurnedOff: true)
        XCTAssertTrue(SecondFactorViewModel(session: FakeSetupSession(reset), announce: { _ in }).setupAfterReset)
    }

    func testSetupStepsAndTheCodesLeaveBeforeTheSessionIsStored() async {
        let fake = FakeSetupSession(enrol)
        fake.startResults = [materialResult]
        fake.confirmResults = [.failed(.invalidCode(attemptsRemaining: 2)), .recoveryCodes(codes)]
        fake.finishResults = [.signedIn]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })

        await model.startSetup()
        guard case .setupConnect(let details) = model.stage else { return XCTFail("expected connect, got \(model.stage)") }
        XCTAssertEqual(details.manualKey, "JBSW Y3DP EHPK 3PXP")
        XCTAssertEqual(details.accountName, "sam.staff@example.com")

        model.setupCode = "111111"
        await model.confirmSetupCode()
        XCTAssertTrue(model.codeIsInvalidInSetup)
        XCTAssertEqual(model.errorText, "That code didn’t work. Check your app and try again. 2 tries left.")
        model.setupCode = "11111"
        model.setupCodeEdited()
        XCTAssertFalse(model.codeIsInvalidInSetup, "an edit clears the refusal")

        model.setupCode = "654321"
        await model.confirmSetupCode()
        XCTAssertEqual(model.stage, .setupCodes(codes))
        XCTAssertEqual(model.setupCode, "")
        XCTAssertFalse(model.canFinishSetup, "Done waits for the acknowledgement")
        await model.finishHeld()
        XCTAssertEqual(fake.finishes, 0)

        model.acknowledged = true
        var stageAtFinish: SecondFactorViewModel.Stage?
        fake.onFinish = { [weak model] in stageAtFinish = model?.stage }
        await model.finishHeld()
        XCTAssertEqual(fake.finishes, 1)
        XCTAssertEqual(stageAtFinish, .finishing, "the codes left the tree before the session was stored")
    }

    func testAnEndedChallengeDropsTheCodesAndShowsTheServersWords() async {
        let fake = FakeSetupSession(enrol)
        fake.startResults = [.failed(.ended(message: "Two-factor authentication is already on."))]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })
        await model.startSetup()
        XCTAssertEqual(model.ending, .ended("Two-factor authentication is already on."))
        XCTAssertFalse(model.canStartSetup)
    }

    func testAFailedFinishAfterTheCodesStartsAgainWithoutTheCodes() async {
        let fake = FakeSetupSession(enrol)
        fake.startResults = [materialResult]
        fake.confirmResults = [.recoveryCodes(codes)]
        fake.finishResults = [.failed(.signInIncomplete(message: "We couldn’t finish signing you in. Please sign in again."))]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })
        await model.startSetup()
        model.setupCode = "654321"
        await model.confirmSetupCode()
        model.acknowledged = true
        await model.finishHeld()
        XCTAssertEqual(model.stage, .finishing)
        XCTAssertEqual(model.ending, .incomplete("We couldn’t finish signing you in. Please sign in again."))
    }

    func testTurnedOffNoticeThenContinue() async {
        let fake = FakeSetupSession(verify)
        fake.verifyResults = [.twoFactorTurnedOff]
        fake.finishResults = [.signedIn]
        var spoken: [String] = []
        let model = SecondFactorViewModel(session: fake, announce: { spoken.append($0) })
        model.switchMode(.recovery)
        model.recoveryCode = "ISSU-EDCO-DE00-0009"
        await model.verify()

        XCTAssertEqual(model.stage, .turnedOff)
        XCTAssertEqual(model.recoveryCode, "")
        XCTAssertEqual(spoken, [TwoFactorTurnedOffText.signedIn])
        XCTAssertEqual(TwoFactorTurnedOffText.signedIn, "Two-factor authentication was turned off for your account. Set it up again in Settings → Security.")
        XCTAssertEqual(fake.finishes, 0, "never signed in silently")

        await model.finishHeld()
        XCTAssertEqual(fake.finishes, 1)
    }

    func testBackOnTheTurnedOffNoticeCancelsAndNeverSignsIn() async {
        let fake = FakeSetupSession(verify)
        fake.verifyResults = [.twoFactorTurnedOff]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })
        model.code = "123456"
        await model.verify()
        XCTAssertEqual(model.stage, .turnedOff)

        await model.backToSignIn()

        XCTAssertEqual(fake.cancels, 1)
        XCTAssertEqual(fake.finishes, 0)
    }

    func testBackIsOffWhileACodeIsWithTheServer() async {
        let fake = FakeSetupSession(verify)
        let gate = Latch()
        fake.verifyGate = gate
        fake.verifyResults = [.failed(.invalidCode(attemptsRemaining: 2))]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })
        model.code = "123456"

        let inFlight = Task { await model.verify() }
        for _ in 0..<100 where !model.verifying { await Task.yield() }
        XCTAssertTrue(model.verifying)
        XCTAssertFalse(model.canGoBack)
        await model.backToSignIn()
        XCTAssertEqual(fake.cancels, 0, "Back does nothing while the code is with the server")

        await gate.open()
        await inFlight.value
        XCTAssertTrue(model.canGoBack)
        await model.backToSignIn()
        XCTAssertEqual(fake.cancels, 1)
    }

    func testSetupRequiredAfterAnIssuedCodeOpensSetupWithTheLine() async {
        let fake = FakeSetupSession(verify)
        fake.verifyResults = [.setupRequired]
        let model = SecondFactorViewModel(session: fake, announce: { _ in })
        model.code = "123456"
        // The session swaps in the NEW enrol challenge before answering.
        fake.secondFactorChallenge = SecondFactorChallenge(token: "t2", expiresAt: nil, email: "sam.staff@example.com", requirement: .enrol, twoFactorTurnedOff: true)
        await model.verify()

        XCTAssertEqual(model.stage, .setupIntro)
        XCTAssertTrue(model.setupAfterReset)
        XCTAssertEqual(model.mode, .authenticator)
        XCTAssertEqual(TwoFactorTurnedOffText.setupNow, "Two-factor authentication was turned off for your account. Your organisation requires it, so set it up again now to finish signing in.")
    }
}

// MARK: Review of #505 @8311c9d6b, I-1: no stored bearer on any challenge route

@MainActor
final class SecondFactorChallengeBearerTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }

    override func setUp() async throws {
        server.reset()
    }

    func testEveryChallengeRouteOmitsTheStoredBearer() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "stored-access", refreshToken: "stored-refresh")
        server.setHandler { request in
            request.url!.path == "/rest/v1/auth/mfa" ? .json(200, "{}") : .empty(204)
        }
        let paths = [
            SecondFactorContract.enrolmentPath,
            SecondFactorContract.enrolmentConfirmPath,
            SecondFactorContract.verifyPath,
            SecondFactorContract.cancelPath,
        ]
        for path in paths {
            try await client.requestVoid(.post, path, body: ["challengeToken": "challenge-enrol-1"])
        }
        for path in paths {
            let sent = try XCTUnwrap(server.requests(to: path).first, path)
            XCTAssertNil(sent.bearer, "\(path) carries only its challenge token")
            XCTAssertEqual(sent.jsonBody?["challengeToken"] as? String, "challenge-enrol-1", path)
        }
        XCTAssertEqual(tokens.accessToken(), "stored-access", "the stored session is untouched")

        // A signed-in route still sends the stored bearer.
        _ = try await client.request(.get, "/auth/mfa", as: EmptyJSON.self)
        XCTAssertEqual(server.requests(to: "/auth/mfa").first?.bearer, "Bearer stored-access")
    }

    func testOnlyTheChallengeRoutesOmitTheBearer() {
        XCTAssertTrue(APIClient.omitsBearer("/auth/mfa/challenge/enrolment"))
        XCTAssertTrue(APIClient.omitsBearer("/auth/mfa/challenge/cancel"))
        XCTAssertTrue(APIClient.omitsBearer("/auth/mfa/challenge/verify?x=1"))
        XCTAssertFalse(APIClient.omitsBearer("/auth/mfa"))
        XCTAssertFalse(APIClient.omitsBearer("/auth/mfa/disable"))
        XCTAssertFalse(APIClient.omitsBearer("/auth/logout"))
        // The separate URLSession stays for the two session-issuing answers only.
        XCTAssertTrue(APIClient.isSessionlessAnswer(SecondFactorContract.verifyPath))
        XCTAssertTrue(APIClient.isSessionlessAnswer(SecondFactorContract.enrolmentConfirmPath))
        XCTAssertFalse(APIClient.isSessionlessAnswer(SecondFactorContract.enrolmentPath))
        XCTAssertFalse(APIClient.isSessionlessAnswer(SecondFactorContract.cancelPath))
    }
}

private struct EmptyJSON: Decodable {}

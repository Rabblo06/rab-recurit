import XCTest
@testable import Crewflow

/// Pure error mapping: identical rules to Flutter's ApiException.userMessage.
final class APIErrorMappingTests: XCTestCase {
    private func payload(_ message: String, code: String? = nil) -> ServerErrorPayload {
        ServerErrorPayload(message: message, code: code)
    }

    func testUnauthorizedAlwaysReadsAsSessionExpiredUnlessClientAuthored() {
        XCTAssertEqual(APIError.from(status: 401, payload: payload("Invalid or expired access token")).userMessage, APIMessages.sessionExpired)
        XCTAssertEqual(APIError.unauthorized(message: "Your session changed while this was loading. Please try again.").userMessage,
                       "Your session changed while this was loading. Please try again.")
        XCTAssertEqual(APIError.sessionChanged.userMessage, APIMessages.sessionChanged)
    }

    func testForbiddenKeepsDomainTextButHidesTechnicalText() {
        XCTAssertEqual(APIError.from(status: 403, payload: payload("This action is not available in this app.", code: "APPLICATION_ROUTE_DENIED")).userMessage,
                       "This action is not available in this app.")
        XCTAssertEqual(APIError.from(status: 403, payload: payload("Forbidden resource")).userMessage, APIMessages.forbidden)
    }

    func testNotFound() {
        XCTAssertEqual(APIError.from(status: 404, payload: payload("Not found.")).userMessage, APIMessages.notFound)
        XCTAssertEqual(APIError.from(status: 404, payload: payload("Offer not found.")).userMessage, "Offer not found.")
    }

    func testConflictCarriesCode() {
        let error = APIError.from(status: 409, payload: payload("You can clock in from 08:45.", code: "CLOCK_IN_TOO_EARLY"))
        XCTAssertEqual(error.code, "CLOCK_IN_TOO_EARLY")
        XCTAssertEqual(error.userMessage, "You can clock in from 08:45.")
        XCTAssertEqual(APIError.from(status: 409, payload: payload("Invalid transition: staff_accepted -> staff_accepted")).userMessage, APIMessages.conflict)
    }

    func testRateLimitedUsesRetryAfterSecondsAndHTTPDate() {
        let seconds = APIError.from(status: 429, payload: payload("x"), retryAfter: "900")
        XCTAssertEqual(seconds, .rateLimited(retryAfterSeconds: 900, message: "Too many requests. Please try again in 15 minutes."))
        XCTAssertEqual(seconds.userMessage, "Too many requests. Please try again in 15 minutes.")

        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        let header = formatter.string(from: now.addingTimeInterval(30))
        XCTAssertEqual(APIError.from(status: 429, payload: payload("x"), retryAfter: header, now: now),
                       .rateLimited(retryAfterSeconds: 30, message: "Too many requests. Please try again in 1 minute."))

        XCTAssertEqual(APIError.from(status: 429, payload: payload("x"), retryAfter: nil),
                       .rateLimited(retryAfterSeconds: 60, message: "Too many requests. Please try again in 1 minute."))
    }

    /// Parity with Flutter #576: a 503 carries its readable `Retry-After`
    /// (at least 1 s); nothing else does, and the 429 path is unchanged.
    func testA503CarriesItsRetryAfterAndNothingElseDoes() {
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x", code: "RATE_LIMIT_UNAVAILABLE"), retryAfter: "5"),
                       .server(status: 503, retryAfterSeconds: 5))
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: "-3"), .server(status: 503, retryAfterSeconds: 1))
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: "0"), .server(status: 503, retryAfterSeconds: 1))
        for header in [nil, "", "soon", "1.5"] as [String?] {
            XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: header), .server(status: 503), "unreadable: \(String(describing: header))")
        }
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: formatter.string(from: now.addingTimeInterval(90)), now: now),
                       .server(status: 503, retryAfterSeconds: 90))
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: formatter.string(from: now.addingTimeInterval(-60)), now: now),
                       .server(status: 503, retryAfterSeconds: 1), "a past date counts as 1 s")
        XCTAssertEqual(APIError.from(status: 500, payload: payload("x"), retryAfter: "90"), .server(status: 500))
        XCTAssertEqual(APIError.from(status: 502, payload: payload("x"), retryAfter: "90"), .server(status: 502))
        let unavailable = APIError.from(status: 503, payload: payload("x"), retryAfter: "5")
        XCTAssertEqual(unavailable.statusCode, 503)
        XCTAssertTrue(unavailable.isTransient)
        XCTAssertFalse(unavailable.endsSession, "a 503 never signs anyone out")
        XCTAssertEqual(unavailable.userMessage, APIMessages.serverError)
        XCTAssertEqual(APIError.from(status: 429, payload: payload("x"), retryAfter: "90"),
                       .rateLimited(retryAfterSeconds: 90, message: "Too many requests. Please try again in 2 minutes."))
    }

    /// Owner 1 Jan 16:00 (Element/Matrix re-check): the edge cases of a 503's
    /// header. Surrounding whitespace is trimmed. A number too big for `Int`,
    /// a malformed date, a unit suffix or an exponent is unreadable: ignored,
    /// so the poll keeps its ordinary backoff. A date days ahead is carried
    /// as is here; `PollScheduler` caps it at 5 minutes.
    func testA503RetryAfterEdgeCases() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: " 7 ", now: now),
                       .server(status: 503, retryAfterSeconds: 7))
        for header in ["99999999999999999999", "Mon, 32 Foo 2027 25:61:61 GMT", "-", "5s", "1e3"] {
            XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: header, now: now),
                           .server(status: 503), "unreadable: \(header)")
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        XCTAssertEqual(APIError.from(status: 503, payload: payload("x"), retryAfter: formatter.string(from: now.addingTimeInterval(2 * 24 * 3600)), now: now),
                       .server(status: 503, retryAfterSeconds: 2 * 24 * 3600))
    }

    func testServerErrorsNeverShowServerText() {
        let error = APIError.from(status: 500, payload: payload("relation \"core.user\" does not exist"))
        XCTAssertEqual(error, .server(status: 500))
        XCTAssertEqual(error.userMessage, APIMessages.serverError)
        XCTAssertEqual(APIError.from(status: 503, payload: payload("Sign-in could not be checked right now.", code: "AUTH_UNAVAILABLE")).userMessage, APIMessages.serverError)
    }

    func testValidationKeepsFieldMessages() {
        let error = APIError.from(status: 400, payload: ServerErrorPayload(message: "email must be an email", messages: ["email must be an email", "password should not be empty"]))
        XCTAssertEqual(error.fieldErrors.count, 2)
        XCTAssertEqual(error.userMessage, "email must be an email")
        // Identifier leaks are hidden.
        XCTAssertEqual(APIError.from(status: 400, payload: payload("property organisationId should not exist")).userMessage, APIMessages.serverError)
    }

    func testTransportMapping() {
        XCTAssertEqual(APIError.from(urlError: URLError(.notConnectedToInternet)).userMessage, APIMessages.offline)
        XCTAssertEqual(APIError.from(urlError: URLError(.secureConnectionFailed)).userMessage, APIMessages.offline)
        XCTAssertEqual(APIError.from(urlError: URLError(.timedOut)).userMessage, APIMessages.timeout)
        XCTAssertEqual(APIError.from(urlError: URLError(.cancelled)), .cancelled)
        XCTAssertEqual(userMessage(for: URLError(.networkConnectionLost)), APIMessages.offline)
        XCTAssertEqual(userMessage(for: NSError(domain: "x", code: 1), fallback: "Fallback text"), "Fallback text")
    }

    func testClassifiers() {
        XCTAssertTrue(APIError.offline.isTransient)
        XCTAssertTrue(APIError.server(status: 503).isTransient)
        XCTAssertFalse(APIError.server(status: 500).isTransient)
        XCTAssertTrue(APIError.server(status: 500).isUncertainOutcome)
        XCTAssertTrue(APIError.defaultTimeout.isUncertainOutcome)
        XCTAssertFalse(APIError.conflict(payload("x")).isUncertainOutcome)
        XCTAssertTrue(APIError.unauthorized(message: "x").endsSession)
        XCTAssertFalse(APIError.forbidden(payload("x", code: "APPLICATION_ACCESS_DENIED")).endsSession)
        XCTAssertFalse(APIError.server(status: 503).endsSession)
    }

    func testUserFacingFilter() {
        XCTAssertTrue(UserFacingText.isUserFacing("This shift is not confirmed for you."))
        XCTAssertFalse(UserFacingText.isUserFacing("Internal server error"))
        XCTAssertFalse(UserFacingText.isUserFacing("TypeError: cannot read undefined"))
        XCTAssertFalse(UserFacingText.isUserFacing("shiftId must be a UUID"))
        XCTAssertFalse(UserFacingText.isUserFacing("bad"))
        XCTAssertFalse(UserFacingText.isUserFacing(String(repeating: "a ", count: 130)))
        XCTAssertFalse(UserFacingText.isUserFacing("Cannot POST /rest/v1/nope"))
    }
}

/// APIClient behaviour against the URLProtocol stub server.
final class APIClientTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }

    override func setUp() {
        super.setUp()
        server.reset()
    }

    func testEveryRequestCarriesMobilePlatformHeaderAndBearerOnlyWhenHeld() async throws {
        let (client, tokens) = makeClient()
        server.setHandler { _ in .json(200, #"{"ok":true}"#) }

        _ = try await client.get("/things", as: Probe.self)
        XCTAssertEqual(server.requests.last?.value(forHTTPHeaderField: "X-Client-Platform"), "mobile")
        XCTAssertEqual(server.requests.last?.value(forHTTPHeaderField: "X-Client-Capabilities"), "mfa-verify,mfa-enrol",
                       "without it an enrolled account gets CLIENT_UPDATE_REQUIRED")
        XCTAssertNil(server.requests.last?.bearer)
        XCTAssertEqual(server.requests.last?.url?.absoluteString, "https://api.test/rest/v1/things")

        try tokens.store(accessToken: "A", refreshToken: "R")
        _ = try await client.get("/things", as: Probe.self)
        XCTAssertEqual(server.requests.last?.bearer, "Bearer A")
        XCTAssertNil(server.requests.last?.value(forHTTPHeaderField: "X-Application-Target"))
    }

    func testHealthCheckHasNoRestPrefixAndNoAuth() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "A", refreshToken: "R")
        server.setHandler { _ in .json(200, #"{"status":"ok"}"#) }
        let healthy = await client.healthCheck()
        XCTAssertTrue(healthy)
        XCTAssertEqual(server.requests.last?.url?.absoluteString, "https://api.test/healthz")
        XCTAssertNil(server.requests.last?.bearer)
    }

    func testEmptyBodyDecodesAsNil() async throws {
        let (client, _) = makeClient()
        server.setHandler { _ in .empty(200) }
        let value = try await client.getOptional("/attendance/me/shift/x", as: Probe.self)
        XCTAssertNil(value)
    }

    func testConcurrent401sShareOneRefreshAndReplayOnce() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            if request.url!.path.hasSuffix("/auth/refresh") {
                Thread.sleep(forTimeInterval: 0.3)
                return .fixture("auth_refresh")
            }
            return request.bearer == "Bearer access-token-2" ? .json(200, #"{"ok":true}"#) : .json(401, #"{"message":"Invalid or expired access token"}"#)
        }

        let results = try await withThrowingTaskGroup(of: Probe.self) { group -> [Probe] in
            for _ in 0..<5 {
                group.addTask { try await client.get("/things", as: Probe.self) }
            }
            var all: [Probe] = []
            for try await probe in group { all.append(probe) }
            return all
        }

        XCTAssertEqual(results.count, 5)
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 1, "single-flight: one rotation for all callers")
        let refresh = try XCTUnwrap(server.requests(to: "/auth/refresh").first)
        XCTAssertEqual(refresh.jsonBody?["refreshToken"] as? String, "r1")
        XCTAssertEqual(refresh.value(forHTTPHeaderField: "X-Client-Platform"), "mobile", "without it /auth/refresh refuses mobile families")
        XCTAssertNil(refresh.bearer)
        XCTAssertEqual(tokens.accessToken(), "access-token-2")
        XCTAssertEqual(tokens.refreshToken(), "refresh-token-2")
    }

    func testRotatedRefreshTokenIsPersistedBeforeAccessToken() async throws {
        let store = RecordingSecureStore()
        let (client, tokens) = makeClient(store: store)
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            if request.url!.path.hasSuffix("/auth/refresh") { return .fixture("auth_refresh") }
            return request.bearer == "Bearer access-token-2" ? .json(200, #"{"ok":true}"#) : .json(401, "{}")
        }
        _ = try await client.get("/things", as: Probe.self)
        XCTAssertEqual(Array(store.writes.suffix(2)), [TokenStore.refreshTokenKey, TokenStore.accessTokenKey])
    }

    func testSecond401AfterReplayDoesNotLoop() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            request.url!.path.hasSuffix("/auth/refresh") ? .fixture("auth_refresh") : .json(401, #"{"message":"Please sign in again."}"#)
        }
        do {
            _ = try await client.get("/things", as: Probe.self)
            XCTFail("expected 401")
        } catch {
            XCTAssertEqual((error as? APIError)?.statusCode, 401)
        }
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 1)
        XCTAssertEqual(server.requests(to: "/things").count, 2, "original + exactly one replay")
    }

    func testRejectedRefreshWipesSessionAndNotifies() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        let expired = expectation(description: "session expired handler")
        await client.setSessionExpiredHandler { expired.fulfill() }
        server.setHandler { request in
            request.url!.path.hasSuffix("/auth/refresh") ? .json(401, #"{"message":"Invalid refresh token"}"#) : .json(401, "{}")
        }
        do {
            _ = try await client.get("/things", as: Probe.self)
            XCTFail("expected 401")
        } catch {
            XCTAssertEqual(error as? APIError, .unauthorized(message: APIMessages.sessionExpired))
        }
        await fulfillment(of: [expired], timeout: 2)
        XCTAssertNil(tokens.accessToken())
        XCTAssertNil(tokens.refreshToken())
    }

    func testRefreshTimeoutOr5xxKeepsTheSession() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            request.url!.path.hasSuffix("/auth/refresh") ? .json(503, #"{"code":"AUTH_UNAVAILABLE","message":"x"}"#) : .json(401, "{}")
        }
        do {
            _ = try await client.request(.post, "/attendance/clock-in", body: ["shiftId": "s"], as: Probe.self)
            XCTFail("expected failure")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 503))
        }
        XCTAssertEqual(tokens.refreshToken(), "r1", "AUTH_UNAVAILABLE must never log anyone out")
    }

    /// Review I-3: a refresh 503 that carries Retry-After keeps the session
    /// too, and the error carries the server's wait.
    func testRefresh503WithRetryAfterKeepsTheSession() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            request.url!.path.hasSuffix("/auth/refresh")
                ? .json(503, #"{"code":"AUTH_UNAVAILABLE","message":"x"}"#, headers: ["Retry-After": "5"])
                : .json(401, "{}")
        }
        do {
            _ = try await client.request(.post, "/attendance/clock-in", body: ["shiftId": "s"], as: Probe.self)
            XCTFail("expected failure")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 503, retryAfterSeconds: 5))
        }
        XCTAssertEqual(tokens.refreshToken(), "r1", "a 503 refresh with Retry-After must never log anyone out")
        XCTAssertEqual(tokens.accessToken(), "old")
    }

    /// H243 (venue Wi-Fi renewal limits): a refresh slowed down with 429
    /// carries the server's Retry-After, keeps the session, and is sent once.
    func testRefresh429WithRetryAfterKeepsTheSession() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "old", refreshToken: "r1")
        server.setHandler { request in
            request.url!.path.hasSuffix("/auth/refresh")
                ? .json(429, #"{"code":"REFRESH_RATE_LIMITED","retryAfter":12}"#, headers: ["Retry-After": "12"])
                : .json(401, "{}")
        }
        do {
            _ = try await client.get("/offers/mine", options: RequestOptions(retry: .never), as: Probe.self)
            XCTFail("expected failure")
        } catch {
            XCTAssertEqual(error as? APIError, .rateLimited(retryAfterSeconds: 12, message: RetryAfter.message(seconds: 12)))
        }
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 1, "a 429 renewal is never re-sent at once")
        XCTAssertEqual(tokens.refreshToken(), "r1", "a 429 refresh must never log anyone out")
        XCTAssertEqual(tokens.accessToken(), "old")
    }

    func test503OnARequestNeverLogsOut() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "A", refreshToken: "R")
        server.setHandler { _ in .json(503, #"{"code":"AUTH_UNAVAILABLE","message":"Sign-in could not be checked right now."}"#) }
        do {
            _ = try await client.get("/offers/mine", options: RequestOptions(retry: .never), as: Probe.self)
            XCTFail("expected 503")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 503))
        }
        XCTAssertEqual(tokens.accessToken(), "A")
        XCTAssertEqual(server.requests(to: "/auth/refresh").count, 0)
    }

    func testForbiddenApplicationRouteIsNotALogout() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "A", refreshToken: "R")
        server.setHandler { _ in .json(403, #"{"code":"APPLICATION_ROUTE_DENIED","message":"This action is not available in this app."}"#) }
        do {
            _ = try await client.get("/payroll/runs", as: Probe.self)
            XCTFail("expected 403")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "APPLICATION_ROUTE_DENIED")
        }
        XCTAssertEqual(tokens.accessToken(), "A")
    }

    func testNonIdempotentMutationIsNeverAutoRetried() async throws {
        let (client, _) = makeClient()
        server.setHandler { _ in .json(503, #"{"message":"Service Unavailable"}"#) }
        do {
            try await client.post("/attendance/clock-in", body: ["shiftId": "s", "qrToken": "q"])
            XCTFail("expected failure")
        } catch let error as APIError {
            XCTAssertTrue(error.isUncertainOutcome, "caller must reload, not resend")
        }
        XCTAssertEqual(server.requests(to: "/attendance/clock-in").count, 1)
    }

    func testOfflineMutationIsNotRetriedButRepeatSafeGetIsRetriedOnce() async throws {
        let (client, _) = makeClient()
        server.setHandler { _ in .failure(.notConnectedToInternet) }
        do {
            try await client.post("/offers/o1/accept")
            XCTFail("expected offline")
        } catch {
            XCTAssertEqual(error as? APIError, .offline)
        }
        XCTAssertEqual(server.requests(to: "/offers/o1/accept").count, 1)

        do {
            _ = try await client.get("/offers/mine", as: Probe.self)
            XCTFail("expected offline")
        } catch {
            XCTAssertEqual((error as? APIError)?.userMessage, APIMessages.offline)
        }
        XCTAssertEqual(server.requests(to: "/offers/mine").count, 2, "repeat-safe GET: one automatic retry")
    }

    /// #598 G1 (the same gap as web #597): a 503 that says when to come back
    /// is sent exactly once, never re-sent 0.5 s later inside the server's
    /// wait; the poll's floor owns the next try. A 503 without the header,
    /// and a 502 even with one, keep today's single automatic retry.
    func testA503WithRetryAfterIsNeverReSentAutomatically() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "A", refreshToken: "R")
        for options in [RequestOptions.backgroundPoll, RequestOptions.default(for: .get)] {
            server.reset()
            server.setHandler { _ in .json(503, #"{"code":"RATE_LIMIT_UNAVAILABLE","message":"x"}"#, headers: ["Retry-After": "5"]) }
            do {
                _ = try await client.get("/offers/mine", options: options, as: Probe.self)
                XCTFail("expected 503")
            } catch {
                XCTAssertEqual(error as? APIError, .server(status: 503, retryAfterSeconds: 5))
            }
            XCTAssertEqual(server.requests(to: "/offers/mine").count, 1, "sent once: the server asked for 5 s")
        }

        server.reset()
        server.setHandler { _ in .json(503, #"{"code":"AUTH_UNAVAILABLE","message":"x"}"#) }
        do {
            _ = try await client.get("/offers/mine", options: .backgroundPoll, as: Probe.self)
            XCTFail("expected 503")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 503))
        }
        XCTAssertEqual(server.requests(to: "/offers/mine").count, 2, "no header: the single automatic retry stays")

        server.reset()
        server.setHandler { _ in .json(502, #"{"message":"x"}"#, headers: ["Retry-After": "5"]) }
        do {
            _ = try await client.get("/offers/mine", options: .backgroundPoll, as: Probe.self)
            XCTFail("expected 502")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 502))
        }
        XCTAssertEqual(server.requests(to: "/offers/mine").count, 2, "a 502's header is not read: the retry stays")
        XCTAssertEqual(tokens.accessToken(), "A", "no 503 ever signs anyone out")
    }

    func testBackgroundPollHeader() async throws {
        let (client, _) = makeClient()
        server.setHandler { _ in .json(200, #"{"ok":true}"#) }
        _ = try await client.get("/offers/mine", options: .backgroundPoll, as: Probe.self)
        XCTAssertEqual(server.requests.last?.value(forHTTPHeaderField: "X-Crewflow-Background"), "1")
    }

    func testDownloadFollowsRedirectWithoutBearer() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "SECRET", refreshToken: "R")
        let pdf = Data("%PDF-1.7 test".utf8)
        server.setHandler { request in
            if request.url!.host == "storage.test" {
                return StubResponse(status: 200, headers: ["Content-Type": "application/pdf", "Content-Disposition": "attachment; filename*=UTF-8''Payslip%20Oct.pdf"], body: pdf)
            }
            return StubResponse(status: 302, headers: ["Location": "https://storage.test/bucket/doc.pdf?X-Amz-Signature=abc"], body: Data())
        }
        let file = try await client.downloadFile("/files/f1/download")
        XCTAssertEqual(file.data, pdf)
        XCTAssertTrue(file.isPDF)
        XCTAssertEqual(file.filename, "Payslip Oct.pdf")
        let apiCall = try XCTUnwrap(server.requests.first)
        XCTAssertEqual(apiCall.bearer, "Bearer SECRET")
        let storageCall = try XCTUnwrap(server.requests.last)
        XCTAssertEqual(storageCall.url?.host, "storage.test")
        XCTAssertNil(storageCall.bearer, "the bearer must never reach the storage host")
        XCTAssertNil(storageCall.value(forHTTPHeaderField: "X-Client-Platform"))
    }

    func testDownloadRefusesInsecureRedirectInRelease() async throws {
        let (client, _) = makeClient()
        server.setHandler { _ in StubResponse(status: 302, headers: ["Location": "http://storage.test/doc.pdf"], body: Data()) }
        do {
            _ = try await client.downloadFile("/files/f1/download")
            XCTFail("expected refusal")
        } catch {
            XCTAssertEqual(error as? APIError, .server(status: 502))
        }
        XCTAssertEqual(server.requests.count, 1)
    }

    func testResponseArrivingAfterSignOutIsDropped() async throws {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "A", refreshToken: "R")
        let arrived = expectation(description: "request reached server")
        let release = DispatchSemaphore(value: 0)
        server.setHandler { request in
            if request.url!.path.hasSuffix("/things") {
                arrived.fulfill()
                _ = release.wait(timeout: .now() + 5)
            }
            return .json(200, #"{"ok":true}"#)
        }
        let call = Task { try await client.get("/things", as: Probe.self) }
        await fulfillment(of: [arrived], timeout: 2)
        await client.endSession()
        release.signal()
        do {
            _ = try await call.value
            XCTFail("a response from the old identity must not be delivered")
        } catch {
            let apiError = error as? APIError
            XCTAssertTrue(apiError == .sessionChanged || apiError == .cancelled)
        }
        XCTAssertNil(tokens.accessToken())
    }
}

/// The refresh gate in isolation (deterministic interleavings).
final class SessionGateTests: XCTestCase {
    func testLateRefreshAfterLogoutIsDiscarded() async throws {
        let tokens = TokenStore(store: InMemorySecureStore())
        try tokens.store(accessToken: "old", refreshToken: "r1")
        let gate = SessionGate(tokens: tokens)
        let entered = Latch()
        let release = Latch()

        let refresh = Task {
            try await gate.refresh { _ in
                await entered.open()
                await release.wait()
                return TokenPair(accessToken: "late-access", refreshToken: "late-refresh")
            }
        }
        await entered.wait()
        await gate.invalidate() // logout / account switch while the refresh is on the wire
        await release.open()

        do {
            _ = try await refresh.value
            XCTFail("late refresh must be discarded")
        } catch {
            XCTAssertEqual(error as? APIError, .sessionChanged)
        }
        XCTAssertNil(tokens.accessToken())
        XCTAssertNil(tokens.refreshToken(), "the late tokens were never written")
    }

    func testConcurrentCallersShareOneFetch() async throws {
        let tokens = TokenStore(store: InMemorySecureStore())
        try tokens.store(accessToken: "old", refreshToken: "r1")
        let gate = SessionGate(tokens: tokens)
        let counter = Counter()
        let release = Latch()

        let tasks = (0..<5).map { _ in
            Task {
                try await gate.refresh { _ in
                    await counter.increment()
                    await release.wait()
                    return TokenPair(accessToken: "new", refreshToken: "r2")
                }
            }
        }
        try await Task.sleep(nanoseconds: 100_000_000)
        await release.open()
        for task in tasks {
            let refreshed = try await task.value
            XCTAssertTrue(refreshed)
        }
        let count = await counter.value
        XCTAssertEqual(count, 1)
        XCTAssertEqual(tokens.refreshToken(), "r2")
    }

    func testRejectedRefreshReturnsFalseAndKeepsTokensForCaller() async throws {
        let tokens = TokenStore(store: InMemorySecureStore())
        try tokens.store(accessToken: "old", refreshToken: "r1")
        let gate = SessionGate(tokens: tokens)
        let refreshed = try await gate.refresh { _ in nil }
        XCTAssertFalse(refreshed)
    }

    func testExpireOnlyForCurrentGeneration() async {
        let tokens = TokenStore(store: InMemorySecureStore())
        try? tokens.store(accessToken: "A", refreshToken: "R")
        let gate = SessionGate(tokens: tokens)
        let stale = await gate.generation
        await gate.invalidate()
        try? tokens.store(accessToken: "B", refreshToken: "R2") // the next account signs in
        let handler = await gate.expireIfCurrent(stale)
        XCTAssertNil(handler)
        XCTAssertEqual(tokens.accessToken(), "B", "a stale 401 never signs out the new identity")
    }
}

actor Counter {
    private(set) var value = 0
    func increment() { value += 1 }
}

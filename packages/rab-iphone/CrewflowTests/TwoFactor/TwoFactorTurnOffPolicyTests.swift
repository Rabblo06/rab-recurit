import XCTest
@testable import Crewflow

/// Owner rules R.1 (26 Dec 21:00): turning off your own two-factor signs you
/// out on all devices; the server ends EVERY session of the account (this one
/// included) and answers 200 `{"signedOut": true}`. While the organisation
/// requires two-factor the server refuses (403 `MFA_REQUIRED_BY_ORGANISATION`,
/// or `MFA_REQUIRED_BY_POLICY` from an older server). The phone follows the
/// answer only.
private let organisationRefusalJSON = #"{"statusCode":403,"code":"MFA_REQUIRED_BY_ORGANISATION","message":"x"}"#
private let policyRefusalJSON = #"{"statusCode":403,"code":"MFA_REQUIRED_BY_POLICY","message":"x"}"#
private let stepUpCodeInvalidJSON = #"{"statusCode":403,"code":"STEP_UP_MFA_INVALID","message":"That code didn’t work. Enter the current code from your authenticator app."}"#

@MainActor
final class TwoFactorTurnOffPolicyTests: XCTestCase {
    private var server: StubServer { URLProtocolStub.server }

    override func setUp() async throws {
        server.reset()
    }

    private func makeModel(answer: @escaping (URLRequest) -> StubResponse) throws -> TwoFactorProofModel {
        let (client, tokens) = makeClient()
        try tokens.store(accessToken: "access-token-1", refreshToken: "refresh-token-1")
        server.setHandler { request in
            request.url!.path == "/rest/v1/auth/mfa/disable" ? answer(request) : .json(404, #"{"message":"Not found."}"#)
        }
        let model = TwoFactorProofModel(action: .turnOff, api: TwoFactorAPI(api: client), hasPassword: true)
        model.password = "correct horse"
        model.code = "123456"
        return model
    }

    func testSignedOutAnswerEndsInSignedOut() async throws {
        let model = try makeModel { _ in .json(200, #"{"signedOut":true}"#) }
        await model.submit()
        XCTAssertEqual(model.outcome, .signedOut)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.password, "", "nothing typed is kept")
        XCTAssertEqual(server.requests(to: "/auth/mfa/disable").count, 1, "sent once")
    }

    func testAnOlderServersNoContentStaysSignedIn() async throws {
        let model = try makeModel { _ in .empty(204) }
        await model.submit()
        XCTAssertEqual(model.outcome, .turnedOff)
    }

    func testOnlyALiteralTrueSignsOut() async throws {
        for body in [#"{"signedOut":"true"}"#, #"{"signedOut":1}"#, #"{"signedOut":false}"#, #"{"signedOut":null}"#, #"{}"#] {
            server.reset()
            let model = try makeModel { _ in .json(200, body) }
            await model.submit()
            XCTAssertEqual(model.outcome, .turnedOff, body)
            XCTAssertNil(model.error, body)
        }
    }

    func testDisableAnswerDecodesLeniently() throws {
        let decoder = CrewflowJSON.makeDecoder()
        XCTAssertTrue(try decoder.decode(TwoFactorDisableAnswer.self, from: Data(#"{"signedOut":true}"#.utf8)).signedOut)
        XCTAssertFalse(try decoder.decode(TwoFactorDisableAnswer.self, from: Data(#"{"signedOut":"yes"}"#.utf8)).signedOut)
        XCTAssertFalse(try decoder.decode(TwoFactorDisableAnswer.self, from: Data(#"[true]"#.utf8)).signedOut)
    }

    func testAWrongCodeNeverSignsOut() async throws {
        let model = try makeModel { _ in .json(403, stepUpCodeInvalidJSON) }
        await model.submit()
        XCTAssertNil(model.outcome)
        XCTAssertEqual(model.error, TwoFactorErrorText.wrongProofCode)
    }

    func testTheOrganisationsRefusalNeverSignsOutAndSaysWhy() async throws {
        for body in [organisationRefusalJSON, policyRefusalJSON] {
            server.reset()
            let model = try makeModel { _ in .json(403, body) }
            await model.submit()
            XCTAssertNil(model.outcome, body)
            XCTAssertEqual(model.error, TwoFactorErrorText.requiredByOrganisation, body)
            XCTAssertEqual(server.requests(to: "/auth/mfa/disable").count, 1, "never resent")
        }
    }
}

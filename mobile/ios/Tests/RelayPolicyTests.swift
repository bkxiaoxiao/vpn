import XCTest
import Libbox

final class RelayPolicyTests: XCTestCase {
    private func fixture() -> [String:Any] { ["authentication":"feishu", "revision":1, "expiresAt":ISO8601DateFormatter().string(from:Date().addingTimeInterval(3600)), "resourcePools":[["id":"p", "name":"测试资源池", "routes":["fixture-node"]]], "config":["outbounds":[["type":"shadowsocks", "tag":"fixture-node", "server":"127.0.0.1", "server_port":8388, "method":"aes-128-gcm", "password":"synthetic-test-only"]]]] }
    private func parse(_ object:[String:Any])throws->Policy {try Policy(data:JSONSerialization.data(withJSONObject:object))}
    func testRejectsUnauthenticatedAndExpiredPolicies() throws {
        var j=fixture();j["authentication"]="local";XCTAssertThrowsError(try parse(j))
        j=fixture();j["expiresAt"]="2000-01-01T00:00:00Z";XCTAssertThrowsError(try parse(j))
    }
    func testRejectsUnassignedRoutesAndMissingPoolCoverage() throws {
        var j=fixture();j["resourcePools"]=[["id":"p","name":"test","routes":["unauthorized"]]];XCTAssertThrowsError(try parse(j))
        j=fixture();j["resourcePools"]=[];XCTAssertThrowsError(try parse(j))
    }
    func testRealCoreAcceptsMobileTunAndEncryptedDNSConfiguration() throws {
        let p=try parse(fixture());let c=CoreController(port:44989,secret:"synthetic-control-secret",selector:"fixture-selector")
        let content=try MobileConfig.make(policy:p,route:"fixture-node",controller:c,host:"control.example.com")
        var error:NSError?;XCTAssertTrue(LibboxCheckConfig(content,&error),error?.localizedDescription ?? "")
        XCTAssertThrowsError(try MobileConfig.make(policy:p,route:"unauthorized",controller:c,host:"control.example.com"))
    }
    func testServiceAddressValidationAndAuthenticationFailureClassification() throws {
        for address in ["http://example.com","https://user:pass@example.com","https://example.com/path","https://example.com?token=secret"] {XCTAssertThrowsError(try EnterpriseAPI(address:address))}
        XCTAssertNoThrow(try EnterpriseAPI(address:MobileConfig.server))
        XCTAssertFalse(RelayFailure("核心校验失败").mustEndSession)
        XCTAssertFalse(RelayFailure("没有获授权的已发布节点",status:403,serverRejectedAuthentication:true).mustEndSession)
        XCTAssertTrue(RelayFailure("设备已停用",status:403,serverRejectedAuthentication:true).mustEndSession)
    }
}

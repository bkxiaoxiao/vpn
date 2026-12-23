import Foundation
import CryptoKit
import UIKit

struct RelayFailure: LocalizedError {
    let message: String
    let status: Int
    let serverRejectedAuthentication: Bool
    init(_ message: String, status: Int = 0, serverRejectedAuthentication: Bool = false) { self.message = message; self.status = status; self.serverRejectedAuthentication = serverRejectedAuthentication }
    var errorDescription: String? { message }
    var isPolicyUnavailable: Bool { status == 409 || (status == 403 && message == "没有获授权的已发布节点") }
    var mustEndSession: Bool { serverRejectedAuthentication && !isPolicyUnavailable }
}
struct AuthStart: Decodable { let authorizationURL: String; let transactionId: String }
struct AuthResult: Decodable { let token: String; let deviceId: String; let name: String; let authentication: String; let expiresAt: String }
struct SessionStatus: Decodable { let authentication: String; let name: String; let expiresAt: String; let deviceId: String }
struct ResourcePool: Equatable, Identifiable {
    let id: String
    let name: String
    let routes: [String]
}
struct Policy {
    let revision: Int
    let expires: Date
    let config: [String: Any]
    let routes: [String]
    let metering: String
    let pools: [ResourcePool]
    let compatibilityWarning: String
    let routePresentation: [String:RoutePresentation]
    init(data: Data) throws {
        guard let j = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              j["authentication"] as? String == "feishu", let revision = j["revision"] as? Int,
              let until = j["expiresAt"] as? String, let expires = Self.date(until), expires > Date(),
              let config = j["config"] as? [String: Any], let outbounds = config["outbounds"] as? [[String: Any]] else {
            throw RelayFailure("未获得有效的飞书授权配置", status: 403)
        }
        let routes = outbounds.filter { !["selector", "direct", "block"].contains($0["type"] as? String ?? "") }.compactMap { $0["tag"] as? String }
        guard !routes.isEmpty, Set(routes).count == routes.count else { throw RelayFailure("管理员尚未分配可用线路，或线路标识重复") }
        if let raw = j["resourcePools"] {
            guard let list = raw as? [[String: Any]], !list.isEmpty else { throw RelayFailure("资源池信息无效，请重新同步") }
            var seen = Set<String>()
            var parsed: [ResourcePool] = []
            for item in list {
                guard let id = item["id"] as? String, !id.isEmpty, seen.insert(id).inserted,
                      let name = item["name"] as? String, !name.isEmpty,
                      let members = item["routes"] as? [String], !members.isEmpty,
                      Set(members).count == members.count, members.allSatisfy({ routes.contains($0) }) else {
                    throw RelayFailure("资源池含未授权或无效线路，请重新同步", status: 403)
                }
                parsed.append(ResourcePool(id: id, name: name, routes: members))
            }
            guard Set(parsed.flatMap(\.routes)) == Set(routes) else { throw RelayFailure("资源池线路信息不完整，请重新同步") }
            self.pools = parsed
        } else { self.pools = [ResourcePool(id: "legacy", name: "全部已授权线路（服务端未分组）", routes: routes)] }
        self.routePresentation = try RoutePresentation.read(j["routeMetadata"],routes:routes)
        let excluded = j["excludedRoutes"] as? [[String: Any]] ?? []
        self.compatibilityWarning = excluded.isEmpty ? "" : "\(excluded.count) 条 SOCKS+TLS 线路与当前核心不兼容，已排除；请管理员更换协议。"
        self.revision = revision; self.expires = expires; self.config = config; self.routes = routes; self.metering = j["metering"] as? String ?? "unmetered"
    }
    var configSignature:Data { (try? JSONSerialization.data(withJSONObject:config,options:.sortedKeys)) ?? Data() }
    static func date(_ value: String) -> Date? {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}
struct EnterpriseAPI {
    let base: URL
    private let session: URLSession
    init(address: String) throws {
        guard let u = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = u.host, u.user == nil, u.password == nil, u.query == nil, u.fragment == nil,
              ["", "/"].contains(u.path), u.scheme == "https" || (u.scheme == "http" && ["127.0.0.1", "localhost", "[::1]", "::1"].contains(host)) else {
            throw RelayFailure("请输入 HTTPS 服务地址；本机测试仅允许 http://127.0.0.1:4181")
        }
        self.base = u
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20; c.timeoutIntervalForResource = 30
        c.httpCookieStorage = nil; c.urlCache = nil
        // Control requests must remain reachable while enabling/disabling our own system proxy.
        c.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0, "ProxyAutoConfigEnable": 0]
        self.session = URLSession(configuration: c)
    }
    func request(_ path: String, method: String = "GET", token: String? = nil, body: [String: Any]? = nil, timeout: TimeInterval = 20) async throws -> Data {
        guard let url = URL(string: path, relativeTo: base)?.absoluteURL else { throw RelayFailure("服务地址无效") }
        var r = URLRequest(url: url); r.httpMethod = method; r.timeoutInterval = timeout
        r.setValue("flags-v1",forHTTPHeaderField:"X-Relay-Route-Presentation")
        if let token { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body { r.setValue("application/json", forHTTPHeaderField: "Content-Type"); r.httpBody = try JSONSerialization.data(withJSONObject: body) }
        let (data, response) = try await session.data(for: r)
        guard let http = response as? HTTPURLResponse else { throw RelayFailure("服务响应无效") }
        guard (200..<300).contains(http.statusCode) else {
            let j = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw RelayFailure(j?["error"] as? String ?? "服务请求失败，请检查服务地址", status: http.statusCode, serverRejectedAuthentication: [401, 403].contains(http.statusCode))
        }
        return data
    }
    func start(challenge: String, installationId: String) async throws -> AuthStart {
        let data = try await request("/api/desktop/auth/start", method: "POST", body: ["challenge":challenge,"installationId":installationId,"platform":"iOS","deviceName":String(UIDevice.current.name.prefix(90))])
        let result = try JSONDecoder().decode(AuthStart.self, from: data)
        guard let url = URL(string: result.authorizationURL), url.scheme == base.scheme, url.host == base.host, url.port == base.port, url.path == "/auth/desktop/start" else { throw RelayFailure("登录地址与企业服务不匹配", status:403) }
        return result
    }
    func exchange(ticket: String, verifier: String, transactionId: String) async throws -> AuthResult {
        let result = try JSONDecoder().decode(AuthResult.self, from: await request("/api/desktop/auth/exchange", method: "POST", body:["ticket":ticket,"verifier":verifier,"transactionId":transactionId]))
        guard result.authentication == "feishu", let expires = Policy.date(result.expiresAt), expires > Date() else { throw RelayFailure("飞书登录凭证无效",status:403) }
        return result
    }
    func status(token: String) async throws -> SessionStatus { try JSONDecoder().decode(SessionStatus.self, from: await request("/api/client/session/renew", method:"POST", token:token, body:[:])) }
    func policy(token: String) async throws -> Policy { try Policy(data: await request("/api/client/policy", token:token)) }
    func ack(_ policy: Policy, stage: String, token: String) async throws { _ = try await request("/api/client/ack", method:"POST", token:token, body:["revision":policy.revision,"stage":stage]) }
}

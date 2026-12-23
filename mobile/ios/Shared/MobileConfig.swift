import Foundation

enum RouteLatency: Equatable, Sendable { case measured(Int), unreachable
    var label: String { switch self { case .measured(let ms): return "\(ms) ms"; case .unreachable: return "不可达" } }
}
struct PoolSummary: Codable, Identifiable { let id: String; let name: String; let routes: [String] }
struct TunnelSnapshot: Codable {
    let authenticated: Bool
    let name: String
    let message: String
    let pool: String
    let route: String
    let revision: Int
    let pools: [PoolSummary]
    let delays: [String: String]
    let routeMetadata: [RoutePresentation]?
}
enum MobileConfig {
    static let server = "https://vpn-243359801139.asia-east1.run.app"
    static let bundle = "cn.wlkey.relay.ios"
    static let tunnelBundle = bundle + ".tunnel"
    static func make(policy: Policy, route: String, controller: CoreController, host: String) throws -> String {
        guard policy.routes.contains(route), policy.expires > Date(), var outs = policy.config["outbounds"] as? [[String: Any]] else { throw RelayFailure("所选线路未授权或配置已过期") }
        let direct = controller.selector + "-direct"
        outs.append(["type":"selector", "tag":controller.selector, "outbounds":policy.routes, "default":route, "interrupt_exist_connections":true])
        outs.append(["type":"direct", "tag":direct])
        let config: [String: Any] = [
            "log": ["disabled":true],
            "dns": ["servers": [["type":"udp", "tag":"bootstrap", "server":"223.5.5.5", "detour":direct], ["type":"https", "tag":"remote", "server":"1.1.1.1", "detour":controller.selector]], "final":"remote", "strategy":"prefer_ipv4"],
            "inbounds": [["type":"tun", "tag":"relay-tun", "address":["172.19.0.1/30", "fdfe:dcba:9876::1/126"], "mtu":1500, "auto_route":true, "stack":"gvisor"]],
            "outbounds": outs,
            "route": ["rules": [["action":"sniff"], ["protocol":"dns", "action":"hijack-dns"], ["domain":[host], "outbound":direct]], "final":controller.selector, "auto_detect_interface":true, "default_domain_resolver":"bootstrap"],
            "experimental": ["clash_api": ["external_controller":"127.0.0.1:\(controller.port)", "secret":controller.secret]]
        ]
        return String(decoding: try JSONSerialization.data(withJSONObject:config, options:[.sortedKeys]), as:UTF8.self)
    }
}

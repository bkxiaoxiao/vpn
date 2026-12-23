import Foundation

struct RoutePresentation: Equatable, Codable {
    let tag: String
    let name: String
    let countryCode: String?
    let quotaAvailable: Bool
    var asset: String { let c=countryCode?.lowercased() ?? "zz"; return c + (quotaAvailable ? "" : "-gray") }
    func compactTitle(delay: String, failed: Bool = false) -> String {
        "\(quotaAvailable && !failed ? "🟢" : "🔴") \(countryCode ?? "—") · \(name) · \(delay)"
    }
    static func read(_ raw: Any?, routes: [String]) throws -> [String:RoutePresentation] {
        guard let raw else{return [:]}
        guard let rows=raw as? [[String:Any]] else{throw RelayFailure("线路图标信息无效")}
        var result:[String:RoutePresentation]=[:]
        for row in rows {
            guard let tag=row["tag"] as? String,routes.contains(tag),result[tag]==nil,let name=row["name"] as? String,!name.isEmpty,let available=row["quotaAvailable"] as? Bool else{throw RelayFailure("线路图标与授权配置不匹配")}
            let code=row["countryCode"] as? String
            guard code==nil || (code!.count==2 && code!.utf8.allSatisfy{(65...90).contains($0)}) else{throw RelayFailure("线路国家信息无效")}
            result[tag]=RoutePresentation(tag:tag,name:name,countryCode:code,quotaAvailable:available)
        }
        return result
    }
    static func fallback(_ route:String)->RoutePresentation {
        let text=route.components(separatedBy:" · ").first ?? route
        let name=text.replacingOccurrences(of:"^(?:🔴|🟢)\\s*",with:"",options:.regularExpression)
        return RoutePresentation(tag:route,name:name,countryCode:nil,quotaAvailable:text.hasPrefix("🟢"))
    }
}

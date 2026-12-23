import Foundation
import UIKit
import AuthenticationServices
import NetworkExtension
import CryptoKit
import Combine

@MainActor final class RelayModel: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    @Published var address = UserDefaults.standard.string(forKey:"server") ?? MobileConfig.server
    @Published var name = "未登录"
    @Published var message = "使用企业飞书账号登录后同步配置。"
    @Published var pool = ""
    @Published var route = ""
    @Published var pools: [PoolSummary] = []
    @Published var delays: [String:String] = [:]
    @Published var revision = 0
    @Published var routePresentation:[String:RoutePresentation]=[:]
    @Published var connected = false
    @Published var authenticated = false
    @Published var busy = false
    @Published var measuring = false
    @Published var connecting = false
    private var token: String?, api: EnterpriseAPI?, auth: ASWebAuthenticationSession?, manager: NETunnelProviderManager?
    private var policy: Policy?, verifier: String?, transaction: String?, authUntil = Date.distantPast
    private var watch: Task<Void,Never>?, observer: NSObjectProtocol?
    private var connectionRequested=false, checkedAt=Date.distantPast
    var visibleRoutes: [String] { pools.first(where:{$0.id == pool})?.routes ?? [] }
    override init() { super.init(); observer = NotificationCenter.default.addObserver(forName:.NEVPNStatusDidChange,object:nil,queue:.main) { [weak self] _ in Task { @MainActor in await self?.refreshStatus() } }; watch = Task { [weak self] in while !Task.isCancelled { try? await Task.sleep(nanoseconds:3_000_000_000); await self?.refreshStatus() } } }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { UIApplication.shared.connectedScenes.compactMap{$0 as? UIWindowScene}.flatMap(\.windows).first(where:{$0.isKeyWindow}) ?? UIWindow() }
    func loadVPN() async {
        do { let list = try await NETunnelProviderManager.loadAllFromPreferences(); manager = list.first(where:{($0.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == MobileConfig.tunnelBundle}); await refreshStatus() }
        catch { message = "无法读取系统 VPN 配置：\(error.localizedDescription)" }
    }
    func login() {
        guard !busy else {return};busy=true
        Task { do {
            let a = try EnterpriseAPI(address:address);api=a
            let v = Self.random(), challenge = Data(SHA256.hash(data:Data(v.utf8))).base64URL
            let id = UserDefaults.standard.string(forKey:"installation") ?? UUID().uuidString
            UserDefaults.standard.set(id,forKey:"installation");UserDefaults.standard.set(a.base.absoluteString,forKey:"server")
            let start = try await a.start(challenge:challenge,installationId:id)
            verifier=v;transaction=start.transactionId;authUntil=Date().addingTimeInterval(300)
            let session = ASWebAuthenticationSession(url:URL(string:start.authorizationURL)!,callbackURLScheme:"relay-enterprise-ios") { [weak self] url,error in Task { @MainActor in await self?.complete(url,error:error) } }
            session.presentationContextProvider=self;session.prefersEphemeralWebBrowserSession=false;auth=session
            guard session.start() else {throw RelayFailure("无法打开系统登录窗口，请重试")};message="请在系统登录窗口完成飞书认证。"
        } catch { busy=false;fail(error) } }
    }
    private func complete(_ url:URL?,error:Error?) async {
        defer {busy=false;auth=nil;verifier=nil;transaction=nil}
        do {
            guard error == nil, let url, let c=URLComponents(url:url,resolvingAgainstBaseURL:false),c.scheme=="relay-enterprise-ios",c.host=="auth",c.path=="/callback",let v=verifier,let tx=transaction,authUntil>Date() else {throw RelayFailure("飞书登录已取消或回调已过期")}
            let tickets=c.queryItems?.filter{$0.name=="ticket"} ?? [], transactions=c.queryItems?.filter{$0.name=="transaction"} ?? []
            guard tickets.count==1,transactions.count==1,transactions[0].value==tx,let ticket=tickets[0].value,let api else {throw RelayFailure("登录回调与本次认证不匹配")}
            let r=try await api.exchange(ticket:ticket,verifier:v,transactionId:tx);token=r.token;name=r.name;authenticated=true
            apply(try await api.policy(token:r.token));message="配置已同步，可以连接。"
        } catch {fail(error)}
    }
    private func apply(_ p:Policy) { routePresentation=p.routePresentation;policy=p;revision=p.revision;pools=p.pools.map{PoolSummary(id:$0.id,name:$0.name,routes:$0.routes)};if !pools.contains(where:{$0.id==pool}) {pool=pools.first?.id ?? ""};if !visibleRoutes.contains(route){route=visibleRoutes.first ?? ""} }
    private func fail(_ error:Error) {message=error.localizedDescription;if let e=error as? RelayFailure,e.mustEndSession {manager?.connection.stopVPNTunnel();clear()} }
    private func clear(){routePresentation=[:];token=nil;policy=nil;authenticated=false;name="未登录";pools=[];route="";pool="";revision=0;delays=[:]}
    func toggleConnection() async {
        guard !connecting else{return}
        if connected {manager?.connection.stopVPNTunnel();message="正在断开连接…";return}
        guard let token, let api else {message="请重新通过飞书登录";return};busy=true;defer{busy=false}
        do {
            _=try await api.status(token:token);apply(try await api.policy(token:token))
            let m=manager ?? NETunnelProviderManager();let p=NETunnelProviderProtocol();p.providerBundleIdentifier=MobileConfig.tunnelBundle;p.serverAddress=api.base.absoluteString;p.disconnectOnSleep=false
            m.protocolConfiguration=p;m.localizedDescription="Relay 企业连接";m.isEnabled=true;m.isOnDemandEnabled=false
            try await m.saveToPreferences();try await m.loadFromPreferences();manager=m
            try (m.connection as! NETunnelProviderSession).startTunnel(options:["token":token as NSString,"server":api.base.absoluteString as NSString,"pool":pool as NSString,"route":route as NSString])
            connectionRequested=true;connecting=true
            message="正在校验授权并建立系统 VPN…"
        } catch {fail(error)}
    }
    func refreshStatus() async {
        let status=manager?.connection.status ?? .invalid
        let live = status == .connected; connected=live;connecting=[.connecting,.reasserting,.disconnecting].contains(status)
        if status == .disconnected && connectionRequested {connectionRequested=false;manager?.connection.fetchLastDisconnectError{[weak self] error in Task{@MainActor in if let error{self?.message="连接已停止："+error.localizedDescription}else{self?.message="连接已断开，登录仍保留。"}}}}
        guard live else{
            if !connecting,let api,let token,Date().timeIntervalSince(checkedAt)>30 {checkedAt=Date();do{_ = try await api.status(token:token)}catch{fail(error)}}
            return
        }
        connectionRequested=false
        do {let data=try await ipc(["action":"status"]);let s=try JSONDecoder().decode(TunnelSnapshot.self,from:data);authenticated=s.authenticated;name=s.name;message=s.message;pool=s.pool;route=s.route;revision=s.revision;pools=s.pools;delays=s.delays;routePresentation=Dictionary(uniqueKeysWithValues:(s.routeMetadata ?? []).map{($0.tag,$0)})}
        catch {message="VPN 正在运行，等待状态同步。"}
    }
    func sync() async {busy=true;defer{busy=false};do{if connected{_ = try await ipc(["action":"sync"]);await refreshStatus()}else if let api,let token{apply(try await api.policy(token:token));message="配置已同步"}}catch{fail(error)}}
    func selectPool(_ id:String) {guard id != pool,let p=pools.first(where:{$0.id==id}),let r=p.routes.first else{return};change(pool:id,route:r)}
    func selectRoute(_ r:String){guard r != route,visibleRoutes.contains(r) else{return};change(pool:pool,route:r)}
    private func change(pool p:String,route r:String){busy=true;Task{defer{busy=false};do{if connected{_ = try await ipc(["action":"select","pool":p,"route":r])};pool=p;route=r;message="已选择线路"}catch{fail(error)}}}
    func measure() async {measuring=true;defer{measuring=false};do{_ = try await ipc(["action":"measure"]);message="正在检测当前资源池线路延迟…"}catch{fail(error)}}
    func logout() async {busy=true;defer{busy=false};if connected{_ = try? await ipc(["action":"logout"])}else if let api,let token{_ = try? await api.request("/api/client/logout",method:"POST",token:token,body:[:])};manager?.connection.stopVPNTunnel();clear();message="已退出飞书账号。"}
    private func ipc(_ body:[String:String]) async throws -> Data {
        guard let s=manager?.connection as? NETunnelProviderSession else{throw RelayFailure("VPN 扩展未连接")};let data=try JSONSerialization.data(withJSONObject:body)
        return try await withCheckedThrowingContinuation { continuation in
            let reply=Reply(continuation);DispatchQueue.global().asyncAfter(deadline:.now()+25){reply.finish(.failure(RelayFailure("VPN 扩展响应超时，请重试")))}
            do{try s.sendProviderMessage(data){data in guard let data else{reply.finish(.failure(RelayFailure("VPN 扩展已结束")));return};if let j=(try? JSONSerialization.jsonObject(with:data)) as? [String:Any],let e=j["error"] as? String{reply.finish(.failure(RelayFailure(e)))}else{reply.finish(.success(data))}}}catch{reply.finish(.failure(error))}
        }
    }
    private static func random()->String{var b=[UInt8](repeating:0,count:32);precondition(SecRandomCopyBytes(kSecRandomDefault,b.count,&b)==errSecSuccess);return Data(b).base64URL}
}
private final class Reply: @unchecked Sendable {
    private let lock=NSLock();private var continuation:CheckedContinuation<Data,Error>?
    init(_ c:CheckedContinuation<Data,Error>){continuation=c}
    func finish(_ r:Result<Data,Error>){lock.lock();let c=continuation;continuation=nil;lock.unlock();c?.resume(with:r)}
}
private extension Data {var base64URL:String{base64EncodedString().replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_").replacingOccurrences(of:"=",with:"")}}

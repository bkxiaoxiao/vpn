import Foundation
import AppKit
import CryptoKit
import Security
import Combine

@MainActor final class AppModel:NSObject,ObservableObject {
    @Published var serverAddress:String = UserDefaults.standard.string(forKey:"RelayServerAddress") ?? "https://vpn-243359801139.asia-east1.run.app"
    @Published var useSystemProxy=true
    @Published private(set) var appRouting = AppRoutingSettings()
    @Published private(set) var appRoutingError = ""
    @Published var isAuthenticated=false
    @Published var isConnected=false
    @Published var busy=false
    @Published var waitingForBrowser=false
    @Published var displayName="未登录"
    @Published var message="请先通过飞书登录，才能同步企业配置与连接。"
    @Published var revision:Int?
    @Published var routes:[String]=[]
    @Published var selectedRoute=""
    @Published var routePresentation:[String:RoutePresentation]=[:]
    @Published private(set) var resourcePools: [ResourcePool] = []
    @Published private(set) var selectedPoolID = ""
    @Published private(set) var activeRoute = ""
    var visibleRoutes: [String] { resourcePools.first { $0.id == selectedPoolID }?.routes ?? [] }
    var canMeasure: Bool { isAuthenticated && policy != nil && !busy && !measuringLatency && !visibleRoutes.isEmpty }
    var poolLatencyDate: Date? { latency.poolUpdates[selectedPoolID] }
    var poolName: String { resourcePools.first { $0.id == selectedPoolID }?.name ?? "" }
    @Published var localPort=0
    @Published var metering=""
    @Published private(set) var compatibilityWarning=""
    @Published var needsRecovery=false
    @Published var lastSync:Date?
    @Published var latency=RouteLatencySnapshot()
    @Published var measuringLatency=false
    private var token:String?
    private var sessionExpires:Date?
    private var policy:Policy?
    private var api:EnterpriseAPI?
    private let browserLogin:BrowserLogin
    private var maintenance:Task<Void,Never>?
    private var latencyTask:Task<Void,Never>?
    private var latencyProbe: ProxyEngine?
    private var latencyBatch=UUID()
    private var generation=UUID()
    private let engine:ProxyEngine
    private let proxy:SystemProxy
    private let installationId:String
    override convenience init(){ self.init(directory:nil) }
    init(directory:URL?,coreURL:URL?=Bundle.main.url(forResource:"sing-box",withExtension:nil),watcherURL:URL?=Bundle.main.url(forResource:"core-watchdog",withExtension:"sh"),opener:@escaping(URL)->Bool = { NSWorkspace.shared.open($0) }) {
        let base=directory ?? FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("RelayEnterprise",isDirectory:true)
        try? FileManager.default.createDirectory(at:base,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        self.engine=ProxyEngine(directory:base,coreURL:coreURL,watcherURL:watcherURL);self.proxy=SystemProxy(directory:base);self.browserLogin=BrowserLogin(opener:opener)
        let identifier=directory == nil ? (UserDefaults.standard.string(forKey:"RelayInstallationId") ?? UUID().uuidString) : UUID().uuidString
        self.installationId=identifier;if directory == nil {UserDefaults.standard.set(identifier,forKey:"RelayInstallationId")}
        super.init();needsRecovery=proxy.needsRecovery
        if directory == nil { do { appRouting = try AppRoutingSettings.load() } catch { appRoutingError = "无法读取应用分流设置，请重新选择并保存后连接。" } }
        if needsRecovery {message="发现上次的代理恢复记录，请先恢复网络代理，再登录连接。"}
        engine.onExit={ [weak self] in guard let self,self.isConnected else{return};self.disconnect();self.message="代理核心已停止，登录仍有效，请重新连接。" }
    }
    private func base64url(_ data:Data)->String {data.base64EncodedString().replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_").replacingOccurrences(of:"=",with:"")}
    func login() async {
        guard !busy,!isAuthenticated else{return}
        let epoch=UUID();generation=epoch;busy=true;message="正在向企业服务申请飞书登录…";defer{if generation==epoch {busy=false}}
        do {
            let service=try EnterpriseAPI(address:serverAddress)
            var random=[UInt8](repeating:0,count:32);guard SecRandomCopyBytes(kSecRandomDefault,random.count,&random)==errSecSuccess else{throw RelayFailure("无法生成安全登录参数")}
            let verifier=base64url(Data(random)),challenge=base64url(Data(SHA256.hash(data:Data(verifier.utf8))))
            let start=try await service.start(challenge:challenge,installationId:installationId)
            guard generation==epoch else{return}
            UserDefaults.standard.set(service.base.absoluteString,forKey:"RelayServerAddress")
            waitingForBrowser=true;message="已在默认浏览器打开飞书登录。完成后会返回客户端；未出现时可点击“重新打开飞书”。"
            let callback=try await browserLogin.begin(url:URL(string:start.authorizationURL)!,transactionId:start.transactionId)
            guard generation==epoch else{return};waitingForBrowser=false
            guard let c=URLComponents(url:callback,resolvingAgainstBaseURL:false),c.scheme=="relay-enterprise",c.host=="auth",c.path=="/callback",let ticket=c.queryItems?.first(where:{$0.name=="ticket"})?.value,c.queryItems?.first(where:{$0.name=="transaction"})?.value==start.transactionId else{throw RelayFailure("登录回调不匹配",status:403)}
            let result=try await service.exchange(ticket:ticket,verifier:verifier,transactionId:start.transactionId)
            guard generation==epoch else{return}
            self.api=service;token=result.token;sessionExpires=Policy.date(result.expiresAt);displayName=result.name;isAuthenticated=true
            UserDefaults.standard.set(service.base.absoluteString,forKey:"RelayServerAddress")
            message="飞书登录成功，正在同步企业配置…"
            try await synchronize(epoch:epoch)
            if generation==epoch {beginMaintenance()}
        } catch {if generation==epoch{handleFailure(error);if isAuthenticated{beginMaintenance()}}}
    }
    func reopenLogin(){
        guard waitingForBrowser else{return}
        if browserLogin.reopen(){message="已重新打开默认浏览器，请完成飞书认证并允许返回 Relay。"}
    }
    func cancelLogin(){guard busy,!isAuthenticated else{return};forceLock("已取消飞书登录，可以重新发起。")}
    @discardableResult func handleLoginCallback(_ url:URL)->Bool {
        guard waitingForBrowser else{return false}
        return browserLogin.accept(url)
    }
    func sync() async {
        guard isAuthenticated,!busy else{return};let epoch=generation;busy=true;defer{if generation==epoch{busy=false}}
        do {try await synchronize(epoch:epoch)}catch {if generation==epoch{handleFailure(error)}}
    }
    private func authorize() async throws -> (EnterpriseAPI,String){
        guard isAuthenticated,let token,let api else {throw RelayFailure("请重新通过飞书登录",status:401,serverRejectedAuthentication:true)}
        let epoch=generation
        let status=try await api.status(token:token);guard generation==epoch else{throw CancellationError()}
        guard status.authentication=="feishu",let serverExpiry=Policy.date(status.expiresAt),serverExpiry>Date() else{throw RelayFailure("服务返回的会话信息无效，请重试")}
        sessionExpires=serverExpiry
        return (api,token)
    }
    private func synchronize(epoch:UUID) async throws {
        let (service,bearer)=try await authorize();let next=try await service.policy(token:bearer);guard generation==epoch else{return}
        let changed=policy != nil && (policy!.configSignature != next.configSignature || routes != next.routes)
        if changed && isConnected {
            let pool=next.pools.first(where:{$0.id==selectedPoolID}) ?? next.pools[0]
            let target=next.routes.contains(activeRoute) ? activeRoute : pool.routes[0]
            do { try await engine.start(policy:next,route:target,appRouting:appRouting,reusePort:localPort);guard generation==epoch,isAuthenticated else{engine.stop();return};activeRoute=target;selectedRoute=target }
            catch { disconnect();throw error }
        }
        if revision != next.revision || routes != next.routes || resourcePools != next.pools {cancelLatency();latency=RouteLatencySnapshot()}
        routePresentation=next.routePresentation;policy=next;revision=next.revision;routes=next.routes;metering=next.metering;compatibilityWarning=next.compatibilityWarning;lastSync=Date()
        if isConnected {try engine.renewAuthorization(next)}
        resourcePools = next.pools
        if !resourcePools.contains(where: { $0.id == selectedPoolID }) { selectedPoolID = resourcePools[0].id }
        repairPoolSelection()
        try await service.ack(next,stage:isConnected ? "applied":"validated",token:bearer)
        if generation==epoch {message=isConnected ? "连接正常，飞书授权已校验。":"配置 v\(next.revision) 已同步。连接前会再次校验飞书授权。"}
    }
    func connect() async {
        do { guard appRoutingError.isEmpty else { throw RelayFailure(appRoutingError) }; _ = try appRouting.route(selector: "validate", direct: "direct") }
        catch { message = friendly(error); return }
        guard isAuthenticated,!busy,!isConnected else{return}
        cancelLatency()
        let epoch=generation;busy=true;defer{if generation==epoch{busy=false}}
        do {
            guard !proxy.needsRecovery else {throw RelayFailure("请先恢复上次的网络代理设置")}
            try await synchronize(epoch:epoch);guard generation==epoch,let policy else{return}
            let (service,bearer)=try await authorize();guard generation==epoch else{return}
            guard appRoutingError.isEmpty else { throw RelayFailure(appRoutingError) }
            message="正在启动已授权线路…";try await engine.start(policy:policy,route:selectedRoute,appRouting:appRouting)
            guard generation==epoch else{engine.stop();return}
            if useSystemProxy{try proxy.enable(port:engine.port)}
            guard generation==epoch else{disconnect();return}
            isConnected=true;activeRoute=selectedRoute;localPort=engine.port;needsRecovery=proxy.needsRecovery
            try await service.ack(policy,stage:"applied",token:bearer)
            guard generation==epoch else{return}
            message=useSystemProxy ? "已连接。当前活动网络的系统代理已接管。":"已连接本地代理。请将测试应用代理设为 127.0.0.1:\(localPort)。"
            refreshLatenciesIfNeeded()
        } catch {if generation==epoch{disconnect();handleFailure(error)}}
    }
    func chooseRoute(_ route:String) async {
        guard isAuthenticated,!busy,visibleRoutes.contains(route),route != selectedRoute else{return}
        guard isConnected else{selectedRoute=route;return}
        let epoch=generation;busy=true;message="正在切换线路…";defer{if generation==epoch{busy=false}}
        do {
            try await synchronize(epoch:epoch)
            guard generation==epoch else{return}
            guard visibleRoutes.contains(route) else{message="该线路授权已更新，请重新选择。";return}
            guard isConnected else{selectedRoute=route;message="配置已更新，线路已选择，请重新连接。";return}
        } catch {if generation==epoch{handleFailure(error)};return}
        do {
            try await engine.select(route)
            guard generation==epoch,isConnected else{return}
            selectedRoute=route;activeRoute=route;message="线路已切换。已有连接会在新线路重新建立。"
        } catch {
            guard generation==epoch,isConnected else{return}
            if let actual=try? await engine.currentRoute(),generation==epoch,isConnected {
                activeRoute=actual;selectedRoute=visibleRoutes.contains(actual) ? actual : ""
                message=actual==route ? "线路已切换。已有连接会在新线路重新建立。":"切换未成功，已保持原线路，请重试。"
            } else if generation==epoch {disconnect();message="无法确认线路切换结果，已断开，请重新连接。"}
        }
    }
    private func repairPoolSelection() {
        if visibleRoutes.contains(selectedRoute) { return }
        selectedRoute = isConnected ? (visibleRoutes.contains(activeRoute) ? activeRoute : "") : (visibleRoutes.first ?? "")
    }
    func choosePool(_ id: String) {
        guard !busy, id != selectedPoolID, resourcePools.contains(where: { $0.id == id }) else { return }
        cancelLatency(); selectedPoolID = id; repairPoolSelection()
        if isConnected { refreshLatenciesIfNeeded() }
    }
    private func cancelLatency() {
        latencyBatch=UUID();latencyTask?.cancel();latencyTask=nil;latencyProbe?.stop();latencyProbe=nil;measuringLatency=false
    }
    func manualLatency() async {
        guard canMeasure else { return }
        let epoch = generation, poolID = selectedPoolID
        busy = true
        do {
            try await synchronize(epoch: epoch)
            guard generation == epoch else { return }
            busy = false
            guard selectedPoolID == poolID else { message = "资源池已更新，请重新选择后测速。"; return }
            refreshLatenciesIfNeeded(force: true)
        } catch {
            if generation == epoch { busy = false; handleFailure(error) }
        }
        if generation == epoch { busy = false }
    }
    private func refreshLatenciesIfNeeded(force: Bool = false) {
        guard isAuthenticated, (isConnected || force), latencyTask == nil, let policy, policy.expires > Date(),
              !visibleRoutes.isEmpty, force || latency.needsRefresh(pool: selectedPoolID) else { return }
        let epoch = generation, batch = UUID(), poolID = selectedPoolID, targets = visibleRoutes
        let connected = isConnected, liveRun = engine.runId, mainCore = engine
        latencyBatch = batch; measuringLatency = true
        message = "正在检测“" + poolName + "”的 \(targets.count) 条线路延迟…"
        latencyTask = Task { [weak self] in
            guard let self else { return }
            var probe: ProxyEngine?
            var directory: URL?
            defer {
                probe?.stop()
                if let directory { try? FileManager.default.removeItem(at: directory) }
                if self.latencyBatch == batch { self.latencyProbe = nil; self.measuringLatency = false; self.latencyTask = nil }
            }
            do {
                let core: ProxyEngine
                if connected { core = mainCore }
                else {
                    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("relay-latency-" + UUID().uuidString)
                    directory = folder
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                    let temp = ProxyEngine(directory: folder); probe = temp; self.latencyProbe = temp
                    try await temp.start(policy: policy, route: targets[0])
                    try Task.checkCancellation(); core = temp
                }
                guard self.generation == epoch, self.latencyBatch == batch, self.selectedPoolID == poolID,
                      !connected || (self.isConnected && mainCore.runId == liveRun) else { return }
                let run = core.runId
                await withTaskGroup(of: (String, RouteLatency).self) { group in
                    var remaining = targets.makeIterator()
                    for _ in 0..<min(4, targets.count) { if let route = remaining.next() { group.addTask { (route, await core.measureLatency(route)) } } }
                    while let (route, result) = await group.next() {
                        guard !Task.isCancelled, self.generation == epoch, self.latencyBatch == batch, self.selectedPoolID == poolID,
                              core.runId == run, !connected || (self.isConnected && mainCore.runId == liveRun) else { group.cancelAll(); return }
                        self.latency.values[route] = result
                        if let next = remaining.next() { group.addTask { (next, await core.measureLatency(next)) } }
                    }
                }
                guard !Task.isCancelled, self.generation == epoch, self.latencyBatch == batch, self.selectedPoolID == poolID,
                      core.runId == run, !connected || (self.isConnected && mainCore.runId == liveRun) else { return }
                self.latency.updatedAt = Date(); self.latency.poolUpdates[poolID] = Date()
                self.message = "“" + self.poolName + "”测速完成；结果为线路 HTTPS 请求延迟。"
            } catch {
                if !Task.isCancelled, self.generation == epoch, self.latencyBatch == batch { self.message = "测速未完成：" + self.friendly(error) }
            }
        }
    }
    func disconnect(){
        cancelLatency()
        engine.stop();isConnected=false;activeRoute="";localPort=0
        do{try proxy.restore();needsRecovery=false;message="已断开，网络代理设置已恢复。"}catch{needsRecovery=proxy.needsRecovery;message="代理已停止，但系统设置尚未恢复。请点击“恢复网络代理”。"}
    }
    func recover(){do{try proxy.restore();needsRecovery=false;message="已恢复之前的系统代理设置。"}catch{needsRecovery=true;message=friendly(error)}}
    func saveAppRouting(_ settings: AppRoutingSettings) throws {
        guard !busy, !isConnected else { throw RelayFailure("请断开连接后修改应用分流") }
        try settings.save(); appRouting = settings; appRoutingError = ""
        message = "应用分流已保存，下次连接生效。"
    }
    func logout(){
        let oldAPI=api,oldToken=token
        forceLock("已退出飞书登录。配置已清理，代理已停止。")
        if let oldAPI,let oldToken{Task{_ = try? await oldAPI.request("/api/client/logout",method:"POST",token:oldToken,body:[:])}}
    }
    private func forceLock(_ reason:String){
        compatibilityWarning=""
        generation=UUID();maintenance?.cancel();maintenance=nil;browserLogin.cancel();waitingForBrowser=false
        token=nil;sessionExpires=nil;api=nil;policy=nil;isAuthenticated=false;displayName="未登录";revision=nil;routes=[];routePresentation=[:];resourcePools=[];selectedPoolID="";selectedRoute="";metering="";lastSync=nil;busy=false;latency=RouteLatencySnapshot()
        disconnect();message=needsRecovery ? reason+" 请恢复网络代理。":reason
    }
    private func waitForPolicy(_ error:Error)->Bool {
        guard isAuthenticated,let failure=error as? RelayFailure,failure.isPolicyUnavailable else{return false}
        compatibilityWarning=""
        disconnect();policy=nil;revision=nil;routes=[];routePresentation=[:];resourcePools=[];selectedPoolID="";selectedRoute="";metering="";lastSync=Date();latency=RouteLatencySnapshot()
        message="飞书登录成功。\(failure.message)，请管理员分配并发布线路后同步配置。"
        return true
    }
    private func handleFailure(_ error:Error) {
        if waitForPolicy(error) { return }
        if !isAuthenticated || (error as? RelayFailure)?.mustEndSession == true { forceLock(friendly(error)); return }
        // Local core/proxy failures and temporary service errors do not revoke
        // Feishu identity. An expired policy stops traffic, not the login UI.
        if let p=policy,p.expires<=Date() { disconnect() }
        message=friendly(error)+" 登录已保留，可直接重试。"
    }
    private func beginMaintenance(){
        maintenance?.cancel();maintenance=Task{[weak self] in
            while !Task.isCancelled {
                do{try await Task.sleep(nanoseconds:30_000_000_000)}catch{return}
                guard let self,self.isAuthenticated else{return}
                let epoch=self.generation
                do{
                    _ = try await self.authorize()
                    guard self.generation==epoch else{return}
                    if !self.busy,(self.lastSync == nil || Date().timeIntervalSince(self.lastSync!)>300 || (self.policy?.expires ?? .distantFuture)<=Date()) {
                        self.busy=true;defer{if self.generation==epoch{self.busy=false}}
                        try await self.synchronize(epoch:epoch)
                    }
                    if !self.busy {self.refreshLatenciesIfNeeded()}
                }catch{if self.generation==epoch{self.handleFailure(error);if !self.isAuthenticated{return}}else{return}}
            }
        }
    }
    private func friendly(_ error:Error)->String {
        if let error=error as? RelayFailure{return error.message}
        if error is URLError{return "无法连接企业服务，请检查服务地址和网络。"}
        return "操作未完成，请重试或联系管理员。"
    }
    func shutdown() async {
        let oldAPI=api,oldToken=token
        forceLock("客户端已退出。")
        if let oldAPI,let oldToken { _ = try? await oldAPI.request("/api/client/logout",method:"POST",token:oldToken,body:[:],timeout:3) }
    }
}

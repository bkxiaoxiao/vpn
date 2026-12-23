import Foundation
import NetworkExtension
import Libbox
import Darwin

final class PacketTunnelProvider: NEPacketTunnelProvider {
    lazy var engine = TunnelEngine(provider:self)
    override func startTunnel(options:[String:NSObject]?,completionHandler:@escaping(Error?)->Void) {
        guard let token=options?["token"] as? String,let server=options?["server"] as? String else {completionHandler(RelayFailure("请打开 Relay，通过飞书登录后连接。"));return}
        Task {do{try await engine.start(server:server,token:token,pool:options?["pool"] as? String ?? "",route:options?["route"] as? String ?? "");completionHandler(nil)}catch{await engine.stop();completionHandler(error)}}
    }
    override func stopTunnel(with reason:NEProviderStopReason,completionHandler:@escaping()->Void) {Task{await engine.stop();completionHandler()}}
    override func handleAppMessage(_ messageData:Data,completionHandler:((Data?)->Void)?) {
        Task {do{let body=try JSONSerialization.jsonObject(with:messageData) as? [String:String] ?? [:];let result=try await engine.handle(body);completionHandler?(result)}catch{completionHandler?(try? JSONSerialization.data(withJSONObject:["error":error.localizedDescription]))}}
    }
}

actor TunnelEngine {
    private weak var provider:PacketTunnelProvider?
    private var core:LibboxCommandServer?, platform:TunnelPlatform?, controller:CoreController?
    private var api:EnterpriseAPI?,token:String?,policy:Policy?,name="未登录",pool="",route="",message="",delays:[String:String]=[:]
    private var sessionExpires=Date.distantPast,syncedAt=Date.distantPast,measuredAt=Date.distantPast
    private var run:UUID?,heartbeat:Task<Void,Never>?,probe:Task<Void,Never>?
    init(provider:PacketTunnelProvider){self.provider=provider}
    private func ensure(_ id:UUID)throws {guard run==id else{throw CancellationError()}}
    func start(server:String,token:String,pool:String,route:String) async throws {
        guard let provider else{throw RelayFailure("VPN 扩展不可用")};await stop();let id=UUID();run=id
        let a=try EnterpriseAPI(address:server);api=a;self.token=token
        let s=try await a.status(token:token);try ensure(id);guard s.authentication=="feishu",let expiry=Policy.date(s.expiresAt),expiry>Date() else{throw RelayFailure("飞书授权无效")};sessionExpires=expiry;name=s.name
        let p=try await a.policy(token:token);try ensure(id);self.policy=p;self.pool=pool;self.route=route;selectDefaults()
        let directory=FileManager.default.urls(for:.cachesDirectory,in:.userDomainMask)[0].appendingPathComponent("RelayCore",isDirectory:true)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        let setup=LibboxSetupOptions();setup.basePath=directory.path;setup.workingPath=directory.path;setup.tempPath=directory.path
        var error:NSError?;guard LibboxSetup(setup,&error) else{throw error ?? RelayFailure("核心初始化失败") as NSError}
        LibboxSetMemoryLimit(true)
        let c=CoreController(port:try Self.freePort(),secret:UUID().uuidString+UUID().uuidString,selector:"relay-"+UUID().uuidString);controller=c
        let content=try MobileConfig.make(policy:p,route:self.route,controller:c,host:a.base.host!)
        guard LibboxCheckConfig(content,&error) else{throw RelayFailure("线路配置未通过核心校验，请联系管理员")}
        try await a.ack(p,stage:"validated",token:token);try ensure(id)
        let platform=TunnelPlatform(provider:provider);self.platform=platform
        guard let core=LibboxNewCommandServer(platform,platform,&error) else{throw error ?? RelayFailure("无法创建核心") as NSError};self.core=core
        try core.start();try core.startOrReloadService(content,options:LibboxOverrideOptions());try await c.select(self.route);try ensure(id)
        syncedAt=Date();message="已连接。切换应用或锁屏后保持连接。";try? await a.ack(p,stage:"applied",token:token);try ensure(id)
        heartbeat=Task{[weak self] in while !Task.isCancelled {try? await Task.sleep(nanoseconds:30_000_000_000);guard !Task.isCancelled else{return};await self?.maintain(id)}}
        measure()
    }
    private func selectDefaults(){guard let policy else{return};let p=policy.pools.first(where:{$0.id==pool}) ?? policy.pools[0];pool=p.id;if !p.routes.contains(route){route=p.routes[0]}}
    func stop() async {run=nil;heartbeat?.cancel();heartbeat=nil;probe?.cancel();probe=nil;try? core?.closeService();core?.close();core=nil;platform=nil;controller=nil;token=nil;policy=nil;delays=[:]}
    private func end(_ error:Error) async {message=error.localizedDescription;await stop();provider?.cancelTunnelWithError(error)}
    private func maintain(_ id:UUID) async {
        guard run==id,let a=api,let token else{return}
        do{let s=try await a.status(token:token);try ensure(id);guard let until=Policy.date(s.expiresAt),s.authentication=="feishu" else{throw RelayFailure("会话校验失败")};sessionExpires=until
            if Date().timeIntervalSince(syncedAt)>300{try await sync()};try ensure(id)
            if Date().timeIntervalSince(measuredAt)>3600{measure()}
        }catch{guard run==id else{return};message="授权检查暂未成功："+error.localizedDescription;if let f=error as? RelayFailure,f.mustEndSession || f.isPolicyUnavailable || f.status==409 {await end(error);return}}
        if run==id,(policy?.expires ?? .distantPast)<=Date() || run==id && sessionExpires<=Date(){await end(RelayFailure("授权校验已到期，已停止 VPN。请检查网络后重新连接。"))}
    }
    private func sync() async throws {
        guard let id=run,let a=api,let token,let c=controller,let core else{throw RelayFailure("VPN 尚未连接")}
        let p=try await a.policy(token:token);try ensure(id);let old=policy
        // Validate before replacing the active policy. A failed core check does not log the employee out.
        let nextPool=p.pools.first(where:{$0.id==pool}) ?? p.pools[0];let nextRoute=nextPool.routes.contains(route) ? route : nextPool.routes[0]
        let content=try MobileConfig.make(policy:p,route:nextRoute,controller:c,host:a.base.host!)
        var error:NSError?;guard LibboxCheckConfig(content,&error) else{let failure=RelayFailure("新配置未通过核心校验，连接已停止；请联系管理员");await end(failure);throw failure}
        let same=(try? JSONSerialization.data(withJSONObject:old?.config ?? [:],options:.sortedKeys)) == (try? JSONSerialization.data(withJSONObject:p.config,options:.sortedKeys))
        if !same{probe?.cancel();do{try core.startOrReloadService(content,options:LibboxOverrideOptions());try await c.select(nextRoute);try ensure(id);delays=[:]}catch{await end(error);throw error}}
        policy=p;pool=nextPool.id;route=nextRoute;syncedAt=Date();message="配置 v\(p.revision) 已同步";try await a.ack(p,stage:"applied",token:token)
    }
    private func measure(){guard let id=run,let c=controller,let p=policy?.pools.first(where:{$0.id==pool}) else{return};probe?.cancel();measuredAt=Date();message="正在检测当前资源池线路延迟…"
        probe=Task{[weak self] in for r in p.routes {guard !Task.isCancelled else{return};let value=await c.latency(r);guard !Task.isCancelled else{return};await self?.storeDelay(r,value:value.label,id:id)};await self?.finishedProbe(id)}
    }
    private func storeDelay(_ route:String,value:String,id:UUID){if run==id{delays[route]=value}}
    private func finishedProbe(_ id:UUID){if run==id{message="当前资源池测速完成 · 每小时更新"}}
    func handle(_ body:[String:String]) async throws -> Data {
        switch body["action"] {
        case "sync":try await sync()
        case "measure":measure()
        case "select":
            guard let id=run,let p=policy,p.expires>Date(),let selectedPool=body["pool"],let selected=body["route"],p.pools.contains(where:{$0.id==selectedPool && $0.routes.contains(selected)}),let c=controller else{throw RelayFailure("线路未授权或配置已过期")}
            try await c.select(selected);try ensure(id);pool=selectedPool;route=selected;message="已切换线路"
        case "logout":if let a=api,let token{_ = try? await a.request("/api/client/logout",method:"POST",token:token,body:[:])};await stop();provider?.cancelTunnelWithError(nil)
        case "status":break
        default:throw RelayFailure("不支持的 VPN 操作")
        }
        return try JSONEncoder().encode(TunnelSnapshot(authenticated:run != nil,name:name,message:message,pool:pool,route:route,revision:policy?.revision ?? 0,pools:policy?.pools.map{PoolSummary(id:$0.id,name:$0.name,routes:$0.routes)} ?? [],delays:delays,routeMetadata:policy.map{p in p.routes.compactMap{p.routePresentation[$0]}}))
    }
    private static func freePort() throws -> Int {let fd=socket(AF_INET,SOCK_STREAM,0);guard fd>=0 else{throw RelayFailure("无法分配控制端口")};defer{Darwin.close(fd)};var a=sockaddr_in();a.sin_len=UInt8(MemoryLayout<sockaddr_in>.size);a.sin_family=sa_family_t(AF_INET);a.sin_addr.s_addr=inet_addr("127.0.0.1");var len=socklen_t(MemoryLayout<sockaddr_in>.size);guard withUnsafePointer(to:&a,{$0.withMemoryRebound(to:sockaddr.self,capacity:1){Darwin.bind(fd,$0,len)}})==0,withUnsafeMutablePointer(to:&a,{$0.withMemoryRebound(to:sockaddr.self,capacity:1){getsockname(fd,$0,&len)}})==0 else{throw RelayFailure("无法分配控制端口")};return Int(UInt16(bigEndian:a.sin_port))}
}

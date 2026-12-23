import SwiftUI

struct ContentView: View {
    @ObservedObject var model: RelayModel
    private let ink = Color(red:0.12,green:0.2,blue:0.16)
    private let green = Color(red:0.12,green:0.45,blue:0.34)
    private func card<Content:View>(@ViewBuilder _ content:() -> Content) -> some View {
        VStack(alignment:.leading,spacing:16,content:content).frame(maxWidth:.infinity,alignment:.leading).padding(22).background(.white,in:RoundedRectangle(cornerRadius:22))
    }
    private func routeLabel(_ route:String)->some View {
        let info=model.routePresentation[route] ?? .fallback(route)
        let path=Bundle.main.path(forResource:info.asset,ofType:"png",inDirectory:"flags") ?? Bundle.main.path(forResource:"zz-gray",ofType:"png",inDirectory:"flags")
        let image=path.flatMap{UIImage(contentsOfFile:$0)} ?? UIImage(systemName:"globe")!
        return Label {Text(info.name + " · " + (model.delays[route] ?? "未检测"))} icon:{Image(uiImage:image).renderingMode(.original).resizable().frame(width:24,height:16)}
    }
    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:22) {
                HStack(spacing:12) { Image(systemName:"arrow.up.right.square.fill").font(.system(size:46)); Text("relay").font(.system(size:46,weight:.bold)) }.foregroundStyle(green)
                Text("企业专属连接 · iOS").font(.subheadline).foregroundStyle(.secondary)
                Text(model.connected ? "连接已就绪" : model.authenticated ? "已通过飞书认证" : "安全连接，从身份开始。").font(.system(size:28,weight:.bold)).foregroundStyle(ink)
                Text("使用企业飞书身份，自动获取管理员分配的网络配置。").font(.subheadline).foregroundStyle(.secondary)
                card {
                    Label("企业服务地址",systemImage:"building.2").font(.headline)
                    TextField("HTTPS 服务地址",text:$model.address).font(.footnote).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled().disabled(model.authenticated || model.busy)
                    HStack { Image(systemName:model.authenticated ? "checkmark.shield" : "lock.shield"); Text(model.name) }.font(.subheadline).foregroundStyle(.secondary)
                    if !model.authenticated { Button(model.busy ? "正在验证…" : "通过飞书登录"){model.login()}.buttonStyle(.borderedProminent).disabled(model.busy).frame(maxWidth:.infinity) }
                }
                card {
                    HStack { Text("企业线路").font(.headline); Spacer(); if model.revision > 0 { Text("配置 v\(model.revision)").font(.caption).foregroundStyle(.secondary) } }
                    if model.pools.isEmpty { Label("登录后自动同步已授权资源",systemImage:"lock").foregroundStyle(.secondary) }
                    else {
                        Picker("资源池",selection:Binding(get:{model.pool},set:{model.selectPool($0)})) { ForEach(model.pools) { Text($0.name).tag($0.id) } }.disabled(model.busy)
                        Picker("选择线路",selection:Binding(get:{model.route},set:{model.selectRoute($0)})) { ForEach(model.visibleRoutes,id:\.self){ routeLabel($0).tag($0) } }.disabled(model.busy)
                        Button { Task { await model.measure() } } label: { Label("手动测速当前资源池",systemImage:"speedometer") }.disabled(!model.connected || model.measuring)
                        Text("首次连接后检测延迟，每小时更新。连接期间可切换资源池和线路。").font(.caption).foregroundStyle(.secondary)
                    }
                }
                if model.authenticated {
                    Button { Task { await model.toggleConnection() } } label: { Label(model.connecting ? "正在处理连接…" : model.connected ? "断开连接" : "连接",systemImage:model.connected ? "stop.circle" : "power").font(.headline).frame(maxWidth:.infinity).padding(10) }.buttonStyle(.borderedProminent).disabled(model.busy || model.connecting)
                    HStack { Button("同步配置") { Task { await model.sync() } }; Spacer(); Button("退出账号",role:.destructive) { Task { await model.logout() } } }.disabled(model.busy)
                }
                Label(model.message,systemImage:"info.circle").font(.footnote).foregroundStyle(.secondary)
                Text("切换应用或锁屏后由系统 VPN 扩展保持连接。退出账号或系统终止 VPN 后需要重新认证。iOS 自由选择应用的分流需要企业 MDM 管理；本版按系统 VPN 接管网络。").font(.caption).foregroundStyle(.secondary)
            }.padding(24)
        }.background(Color(red:0.96,green:0.975,blue:0.96)).tint(green)
    }
}

using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;

namespace RelayEnterprise;

public sealed class ClientModel : INotifyPropertyChanged
{
    readonly CoreEngine core;
    readonly SystemProxy proxy;
    readonly BrowserLogin browser;
    readonly ClientSettings settings;
    EnterpriseApi? api;
    string? token;
    DateTimeOffset sessionExpires;
    Policy? policy;
    string? activeRoute;
    CancellationTokenSource? action;
    CancellationTokenSource? probes;
    Guid generation = Guid.NewGuid();
    DateTimeOffset? lastSync;
    readonly Dictionary<string, DateTimeOffset> poolLatency = new(StringComparer.Ordinal);
    readonly List<RouteView> allRouteViews = [];
    CoreEngine? latencyProbe;
    ResourcePool? selectedPool;
    bool refiltering;
    public IReadOnlyList<ResourcePool> ResourcePools { get; private set; } = [];
    public ResourcePool? SelectedPool { get => selectedPool; set { if (!refiltering && value is not null) ChoosePool(value.Id); } }
    public bool CanPickPool => IsAuthenticated && ResourcePools.Count > 0 && !Busy;
    public bool CanMeasure => HasRoutes && !Busy && !MeasuringLatency;
    public string ActiveRouteLabel => IsConnected && activeRoute is not null ? "当前连接：" + (policy?.Presentation.GetValueOrDefault(activeRoute)?.Name ?? activeRoute.Split(" · ")[0]) + (SelectedPool?.Routes.Contains(activeRoute) == true ? "" : "（其他资源池；选择下方线路可切换）") : "";
    bool maintenanceRunning;
    bool protocolReady = true;
    string address;
    RouteView? selected;
    public event PropertyChangedEventHandler? PropertyChanged;
    public ObservableCollection<RouteView> Routes { get; } = [];
    public string ServerAddress { get => address; set { address = value; Changed(); } }
    public RouteView? SelectedRoute { get => selected; set { selected = value; Changed(); } }
    public bool UseSystemProxy { get; set; } = true;
    public AppRoutingSettings AppRouting { get; private set; } = AppRoutingSettings.Default;
    public string? AppRoutingError { get; private set; }
    public string AppRoutingLabel => AppRoutingError ?? AppRouting.Summary;
    public bool IsAuthenticated { get; private set; }
    public bool IsConnected { get; private set; }
    public bool Busy { get; private set; }
    public bool WaitingBrowser { get; private set; }
    public bool MeasuringLatency { get; private set; }
    public string Name { get; private set; } = "未登录";
    public string Message { get; private set; } = "请先通过飞书登录，才能同步企业配置与连接。";
    public string AuthLabel => IsAuthenticated ? "✓ 已通过飞书认证" : "🔒 飞书登录保护";
    public string Headline => IsConnected ? "连接已就绪" : "安全连接，从身份开始。";
    public string LoginLabel => WaitingBrowser ? "重新打开飞书" : Busy ? "正在验证…" : "通过飞书登录";
    public string LoginStep => IsAuthenticated ? "✓ 飞书登录" : "1  飞书登录";
    public string SyncStep => policy is not null ? "✓ 同步配置" : "2  同步配置";
    public string ConnectStep => IsConnected ? "✓ 连接使用" : "3  连接使用";
    public string RevisionLabel => policy is null ? "" : $"配置 v{policy.Revision}";
    public string LatencyLabel => MeasuringLatency ? "正在检测线路延迟…" : SelectedPool is { } pool && poolLatency.TryGetValue(pool.Id, out var at) ? $"延迟更新于 {at.ToLocalTime():HH:mm} · 每小时更新" : "可手动检测当前资源池，连接后每小时更新";
    public string MeteringLabel => policy?.Metering == "gateway" ? "企业网关计量模式" : "外购节点直连 · 不包含企业网关用量统计";
    public string CompatibilityWarning => policy?.CompatibilityWarning ?? "";
    public string PortLabel => IsConnected ? $"本地代理 127.0.0.1:{core.Port} · 每 30 秒校验授权" : "";
    public bool HasRoutes => IsAuthenticated && Routes.Count > 0;
    public bool EmptyRoutes => !HasRoutes;
    public bool ShowLogin => !IsAuthenticated;
    public bool CanLogin => protocolReady && !IsAuthenticated && (!Busy || WaitingBrowser);
    public bool CanCancel => Busy && !IsAuthenticated;
    public bool CanSync => IsAuthenticated && !Busy && !IsConnected;
    public bool CanConnect => IsAuthenticated && policy is not null && SelectedRoute is not null && !Busy && !IsConnected && !proxy.NeedsRecovery;
    public bool CanEditAddress => !IsAuthenticated && !Busy;
    public bool CanPickRoute => HasRoutes && !Busy;
    public bool CanEditProxy => !IsConnected && !Busy;
    public bool ShowRecovery => proxy.NeedsRecovery && !IsConnected;
    public ClientModel(Action<Action> dispatch)
    {
        settings = LocalStorage.Settings(); address = settings.ServerAddress;
        AppRouting = AppRoutingSettings.Load(LocalStorage.DirectoryPath, out var routingError); AppRoutingError = routingError;
        try { System.IO.File.Delete(System.IO.Path.Combine(LocalStorage.DirectoryPath, "core-run.json")); } catch { }
        core = new(LocalStorage.DirectoryPath); proxy = new(LocalStorage.DirectoryPath);
        browser = new(uri => { try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); return true; } catch { return false; } });
        core.UnexpectedExit += () => { var run = core.RunId; dispatch(() => { if (IsConnected && core.RunId == run) { Disconnect(); Say("代理核心已停止，登录仍有效，请重新连接。"); } }); };
        if (proxy.NeedsRecovery) Message = "发现上次的代理恢复记录，请先恢复系统代理，再连接。";
    }
    void Changed() => PropertyChanged?.Invoke(this, new(string.Empty));
    void Say(string text) { Message = text; Changed(); }
    static string Friendly(Exception error) => error is ClientFailure ? error.Message : error is OperationCanceledException ? "操作已取消或请求超时，请重试。" : "操作未完成，请检查网络或联系管理员。";
    public void ConfigurationError() { protocolReady = false; Say("无法注册登录回调，请重新运行安装程序后重试。"); }
    public bool AcceptCallback(Uri uri) => WaitingBrowser && browser.Accept(uri);
    public void Reopen() { if (WaitingBrowser) Say(browser.Reopen() ? "已重新打开默认浏览器，请完成飞书认证并允许返回 Relay。" : "无法打开默认浏览器，请取消后重试。"); }
    public void CancelLogin() { if (Busy && !IsAuthenticated) Lock("已取消飞书登录，可以重新发起。"); }
    public async Task Login()
    {
        if (IsAuthenticated || Busy || !protocolReady) return;
        var epoch = generation = Guid.NewGuid(); using var cancellation = new CancellationTokenSource(); action = cancellation;
        Busy = true; Say("正在向企业服务申请飞书登录…"); EnterpriseApi? service = null;
        try
        {
            service = new(ServerAddress); var binding = ProtocolSecurity.CreateBinding();
            var start = await service.Start(binding.Challenge, settings.InstallationId, cancellation.Token);
            if (generation != epoch) return;
            LocalStorage.SaveSettings(settings with { ServerAddress = service.Base.AbsoluteUri });
            WaitingBrowser = true; Say("已在默认浏览器打开飞书登录。完成后会返回客户端。");
            var callback = await browser.Begin(new(start.AuthorizationURL), start.TransactionId, cancellation.Token);
            if (generation != epoch) return;
            WaitingBrowser = false; Changed();
            var grant = ProtocolSecurity.Callback(callback, start.TransactionId) ?? throw new ClientFailure("登录回调不匹配。", 403);
            var result = await service.Exchange(grant.Ticket, binding.Verifier, start.TransactionId, cancellation.Token);
            if (generation != epoch) return;
            api = service; token = result.Token; sessionExpires = DateTimeOffset.Parse(result.ExpiresAt); Name = result.Name; IsAuthenticated = true;
            Say("飞书登录成功，正在同步企业配置…");
            await Synchronize(epoch, cancellation.Token);
        }
        catch (Exception error) { if (generation == epoch) HandleFailure(error); }
        finally
        {
            if (!ReferenceEquals(api, service)) service?.Dispose();
            if (ReferenceEquals(action, cancellation)) action = null;
            if (generation == epoch) { Busy = false; Changed(); }
        }
    }
    async Task<(EnterpriseApi Api, string Token)> Authorize(CancellationToken cancellation)
    {
        if (!IsAuthenticated || token is null || api is null) throw new ClientFailure("请重新通过飞书登录。", 401, true);
        var epoch = generation;
        var service = api; var bearer = token; var status = await service.Status(bearer, cancellation);
        if (generation != epoch) throw new OperationCanceledException();
        if (status.Authentication != "feishu" || !DateTimeOffset.TryParse(status.ExpiresAt, out var expires) || expires <= DateTimeOffset.UtcNow) throw new ClientFailure("服务返回的会话信息无效，请重试。");
        sessionExpires = expires;
        return (service, bearer);
    }
    async Task Synchronize(Guid epoch, CancellationToken cancellation)
    {
        var (service, bearer) = await Authorize(cancellation); var next = await service.Policy(bearer, cancellation);
        if (generation != epoch) return;
        var changed = policy is null || !System.Text.Json.Nodes.JsonNode.DeepEquals(policy.Outbounds,next.Outbounds) || !policy.Routes.SequenceEqual(next.Routes);
        var poolChanged = !SamePools(ResourcePools, next.Pools);
        if (changed || poolChanged) { CancelProbes(); poolLatency.Clear(); }
        if (changed)
        {
            if (IsConnected) {
                var retained=activeRoute is not null && next.Routes.Contains(activeRoute)?activeRoute:next.Pools.FirstOrDefault(p=>p.Id==selectedPool?.Id)?.Routes.FirstOrDefault() ?? next.Routes[0];
                var retainedPort=core.Port;
                try {await core.Start(next,retained,cancellation,AppRouting,retainedPort);if(generation!=epoch){core.Stop();return;}activeRoute=retained;}catch{Disconnect();throw;}
            }
            allRouteViews.Clear(); foreach (var route in next.Routes) allRouteViews.Add(new(route));
        }
        foreach(var view in allRouteViews)view.SetPresentation(next.Presentation.GetValueOrDefault(view.Tag));
        var previousPool = selectedPool?.Id;
        policy = next; lastSync = DateTimeOffset.UtcNow; ResourcePools = next.Pools;
        selectedPool = ResourcePools.FirstOrDefault(p => p.Id == previousPool) ?? ResourcePools[0];
        Refilter();
        if (IsConnected) core.Renew(next);
        await service.Ack(next, IsConnected ? "applied" : "validated", bearer, cancellation);
        if (generation == epoch) Say(IsConnected ? "连接正常，飞书授权已校验。" : $"配置 v{next.Revision} 已同步，可以连接。");
    }
    public async Task Sync()
    {
        if (!CanSync) return;
        var epoch = generation; using var cancellation = new CancellationTokenSource(); action = cancellation; Busy = true; Changed();
        try { await Synchronize(epoch, cancellation.Token); }
        catch (Exception error) { if (generation == epoch) HandleFailure(error); }
        finally { if (ReferenceEquals(action, cancellation)) action = null; if (generation == epoch) { Busy = false; Changed(); } }
    }
    public async Task Connect()
    {
        if (!CanConnect) return;
        CancelProbes();
        try { if (AppRoutingError is not null) throw new ClientFailure(AppRoutingError); AppRouting.Route("validate", "direct"); }
        catch (Exception error) { Say(Friendly(error)); return; }
        var epoch = generation; using var cancellation = new CancellationTokenSource(); action = cancellation; Busy = true; Changed();
        try
        {
            await Synchronize(epoch, cancellation.Token);
            if (generation != epoch || policy is null || SelectedRoute is null) return;
            var (service, bearer) = await Authorize(cancellation.Token);
            if (generation != epoch) return;
            Say("正在启动已授权线路…"); await core.Start(policy, SelectedRoute.Tag, cancellation.Token, AppRouting);
            if (generation != epoch) { core.Stop(); return; }
            if (UseSystemProxy) proxy.Enable(core.Port);
            Watchdog.Start(core, proxy);
            IsConnected = true; activeRoute = SelectedRoute.Tag;
            await service.Ack(policy, "applied", bearer, cancellation.Token);
            if (generation != epoch) return;
            Say(UseSystemProxy ? "已连接。当前用户的系统代理已接管。" : $"已连接本地代理 127.0.0.1:{core.Port}。");
            StartProbesIfDue();
        }
        catch (Exception error) { if (generation == epoch) { Disconnect(); HandleFailure(error); } }
        finally { if (ReferenceEquals(action, cancellation)) action = null; if (generation == epoch) { Busy = false; Changed(); } }
    }
    public async Task ChooseRoute()
    {
        var desired = SelectedRoute?.Tag;
        if (refiltering || Busy || !IsAuthenticated || desired is null || !Routes.Any(r => r.Tag == desired) || !IsConnected || desired == activeRoute) return;
        var epoch = generation; using var cancellation = new CancellationTokenSource(); action = cancellation; Busy = true; Say("正在切换线路…");
        try
        {
            try { await Synchronize(epoch, cancellation.Token); }
            catch (Exception error) { if (generation == epoch) HandleFailure(error); return; }
            if (generation != epoch) return;
            if (!Routes.Any(r => r.Tag == desired)) { Say("该线路授权已更新，请重新选择。"); return; }
            if (!IsConnected) { SelectedRoute = Routes.First(r => r.Tag == desired); Say("配置已更新，请重新连接。"); return; }
            try { await core.Select(desired, cancellation.Token); activeRoute = desired; }
            catch
            {
                if (generation != epoch) return;
                try { activeRoute = await core.Selected(cancellation.Token); }
                catch { Disconnect(); Say("无法确认切换结果，已断开，请重新连接。"); return; }
            }
            if (generation != epoch || !IsConnected) return;
            SelectedRoute = Routes.FirstOrDefault(r => r.Tag == activeRoute);
            Say(activeRoute == desired ? "线路已切换，已有连接会在新线路重新建立。" : "切换未成功，已保持原线路，请重试。");
        }
        finally { if (ReferenceEquals(action, cancellation)) action = null; if (generation == epoch) { Busy = false; Changed(); } }
    }
    static bool SamePools(IReadOnlyList<ResourcePool> a, IReadOnlyList<ResourcePool> b) =>
        a.Count == b.Count && a.Zip(b).All(pair => pair.First.Id == pair.Second.Id && pair.First.Name == pair.Second.Name && pair.First.Routes.SequenceEqual(pair.Second.Routes));
    void Refilter()
    {
        refiltering = true;
        try {
            var previous = SelectedRoute?.Tag;
            Routes.Clear();
            if (selectedPool is not null) foreach (var tag in selectedPool.Routes) {
                var route = allRouteViews.FirstOrDefault(r => r.Tag == tag); if (route is not null) Routes.Add(route);
            }
            SelectedRoute = Routes.FirstOrDefault(r => r.Tag == previous)
                ?? (IsConnected ? Routes.FirstOrDefault(r => r.Tag == activeRoute) : Routes.FirstOrDefault());
        } finally { refiltering = false; Changed(); }
    }
    public void ChoosePool(string id)
    {
        if (Busy || selectedPool?.Id == id) return;
        var pool = ResourcePools.FirstOrDefault(p => p.Id == id); if (pool is null) return;
        CancelProbes(); selectedPool = pool; Refilter();
        if (IsConnected) StartProbesIfDue();
    }
    void CancelProbes()
    {
        var previous = probes; probes = null; previous?.Cancel(); latencyProbe?.Stop(); latencyProbe = null; MeasuringLatency = false; Changed();
    }
    public async Task ManualLatency()
    {
        if (!CanMeasure) return;
        var epoch = generation; var requestedPool = selectedPool?.Id;
        using var cancellation = new CancellationTokenSource(); action = cancellation; Busy = true; Changed();
        try {
            await Synchronize(epoch, cancellation.Token);
            if (generation != epoch) return;
            Busy = false; Changed();
            if (selectedPool?.Id != requestedPool) { Say("资源池已更新，请重新选择后测速。"); return; }
            StartProbesIfDue(true);
        } catch (Exception error) { if (generation == epoch) HandleFailure(error); }
        finally { if (ReferenceEquals(action, cancellation)) action = null; if (generation == epoch) { Busy = false; Changed(); } }
    }
    void StartProbesIfDue(bool force = false)
    {
        if (!IsAuthenticated || (!IsConnected && !force) || probes is not null || selectedPool is null || policy is null || Routes.Count == 0) return;
        DateTimeOffset? updated = poolLatency.TryGetValue(selectedPool.Id, out var at) ? at : null;
        if (!force && !ProtocolSecurity.NeedsLatencyRefresh(updated, DateTimeOffset.UtcNow)) return;
        var epoch = generation; var run = core.RunId; var connected = IsConnected; var pool = selectedPool; var currentPolicy = policy;
        var source = new CancellationTokenSource(); probes = source; MeasuringLatency = true;
        Say($"正在检测“{pool.Name}”的 {Routes.Count} 条线路延迟…");
        _ = RefreshLatencies(epoch, run, connected, pool.Id, currentPolicy, Routes.ToArray(), source);
    }
    async Task RefreshLatencies(Guid epoch, Guid? run, bool connected, string poolId, Policy currentPolicy, RouteView[] targets, CancellationTokenSource source)
    {
        using var limit = new SemaphoreSlim(4); CoreEngine? probe = null; string? directory = null;
        bool Current() => generation == epoch && ReferenceEquals(probes, source) && selectedPool?.Id == poolId && !source.IsCancellationRequested && (!connected || (IsConnected && core.RunId == run));
        try
        {
            var measuringCore = core;
            if (!connected) {
                directory = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "relay-latency-" + Guid.NewGuid().ToString("N"));
                LocalStorage.EnsurePrivateDirectory(directory);
                probe = new(directory); latencyProbe = probe; measuringCore = probe;
                await probe.Start(currentPolicy, targets[0].Tag, source.Token);
            }
            if (!Current()) return;
            await Task.WhenAll(targets.Select(async route =>
            {
                await limit.WaitAsync(source.Token);
                try
                {
                    if (!Current()) return;
                    var ms = await measuringCore.Latency(route.Tag, source.Token);
                    if (Current()) route.SetLatency(ms);
                }
                finally { limit.Release(); }
            }));
            if (Current()) { poolLatency[poolId] = DateTimeOffset.UtcNow; Say("“" + selectedPool!.Name + "”测速完成；结果为线路 HTTPS 请求延迟。"); }
        }
        catch (OperationCanceledException) { }
        catch (Exception error) { if (Current()) Say("测速未完成：" + Friendly(error)); }
        finally
        {
            probe?.Dispose();
            if (directory is not null) { try { System.IO.Directory.Delete(directory, true); } catch { } }
            if (ReferenceEquals(probes, source)) { probes = null; latencyProbe = null; MeasuringLatency = false; Changed(); }
            source.Dispose();
        }
    }
    public async Task Maintain()
    {
        if (maintenanceRunning || !IsAuthenticated) return;
        maintenanceRunning = true; var epoch = generation;
        try
        {
            await Authorize(CancellationToken.None);
            if (generation != epoch) return;
            if (IsConnected && !core.Running) { Disconnect(); Say("代理核心已停止，登录仍有效，请重新连接。"); }
            if (!Busy && (lastSync is null || DateTimeOffset.UtcNow - lastSync > TimeSpan.FromMinutes(5) || policy?.Expires <= DateTimeOffset.UtcNow)) {
                Busy=true;Changed();try{await Synchronize(epoch,CancellationToken.None);}finally{if(generation==epoch){Busy=false;Changed();}}
            }
            if (!Busy) StartProbesIfDue();
        }
        catch (Exception error) { if (generation == epoch) HandleFailure(error); }
        finally { maintenanceRunning = false; }
    }
    public void Disconnect()
    {
        CancelProbes(); core.Stop(); IsConnected = false; activeRoute = null; if (SelectedRoute is null) Refilter();
        try { proxy.Restore(); Say("已断开，系统代理设置已恢复。"); }
        catch { Say("代理已停止，但系统设置尚未恢复。请点击恢复系统代理。"); }
    }
    public void Recover() { try { proxy.Restore(true); Say("已恢复之前的系统代理设置。"); } catch (Exception error) { Say(Friendly(error)); } }
    public void SaveAppRouting(AppRoutingSettings next)
    {
        if (!CanEditProxy) throw new ClientFailure("请断开连接后修改应用分流。");
        next.Save(LocalStorage.DirectoryPath); AppRouting = next; AppRoutingError = null; Say("应用分流已保存，下次连接生效。");
    }
    bool WaitForPolicy(Exception error)
    {
        if (!IsAuthenticated || error is not ClientFailure { PolicyUnavailable: true }) return false;
        Disconnect(); policy = null; Routes.Clear(); allRouteViews.Clear(); ResourcePools = []; selectedPool = null; SelectedRoute = null; poolLatency.Clear(); lastSync = DateTimeOffset.UtcNow;
        Say("飞书登录成功。" + error.Message + " 请管理员分配并发布线路后同步配置。"); return true;
    }
    void HandleFailure(Exception error)
    {
        if (WaitForPolicy(error)) return;
        if (!IsAuthenticated || error is ClientFailure { MustEndSession: true }) { Lock(Friendly(error)); return; }
        if (policy?.Expires <= DateTimeOffset.UtcNow) Disconnect();
        Say(Friendly(error) + " 登录已保留，可直接重试。");
    }
    void Lock(string reason)
    {
        generation = Guid.NewGuid(); action?.Cancel(); browser.Cancel();
        token = null; sessionExpires = default; api?.Dispose(); api = null; policy = null;
        IsAuthenticated = false; Name = "未登录"; Routes.Clear(); allRouteViews.Clear(); ResourcePools = []; selectedPool = null; SelectedRoute = null; lastSync = null; poolLatency.Clear(); WaitingBrowser = false; Busy = false;
        Disconnect(); Say(proxy.NeedsRecovery ? reason + " 请恢复系统代理。" : reason);
    }
    public async Task Logout()
    {
        var service = api; var bearer = token; api = null; Lock("已退出飞书登录，配置已清理。");
        if (service is not null)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try { if (bearer is not null) await service.Request("/api/client/logout", bearer, new { }, timeout.Token); } catch { } finally { service.Dispose(); }
        }
    }
    public void Shutdown() { Lock("客户端已退出。"); core.Dispose(); }
}

// Probes use ordinary inactive tabs: Chrome may omit proxy authentication
// events for fetches initiated by a service worker itself.
export const PROBE_HOST = "cp.cloudflare.com";
const validUntil = (value, now) => Number.isFinite(Date.parse(value)) && Date.parse(value) > now;
const sameEndpoint = (a, b) => a.scheme === b.scheme && a.host === b.host && a.port === b.port;
const sameCredentials = (a, b) => a.username === b.username && a.password === b.password;

export class PoolLatency {
  constructor(owner, { timeout = 10000, clock = () => performance.now() } = {}) {
    this.owner = owner; this.timeout = timeout; this.clock = clock; this.run = null;
  }
  get running() { return Boolean(this.run); }
  get progress() { return this.run ? { done: this.run.done, total: this.run.total } : { done: 0, total: 0 }; }
  live(run) {
    const o = this.owner;
    return this.run === run && !run.cancelled && run.epoch === o.generation && o.session.connected
      && o.session.token && o.session.proxy?.fingerprint === run.base.fingerprint
      && o.session.activeRouteId === run.routeId && validUntil(o.session.policy?.expiresAt, o.now());
  }
  async start() {
    const o = this.owner;
    await o.initialize(); o.requireSession();
    if (this.running || o.busy || o.maintenanceRunning) throw new Error("其他操作正在进行，请稍后测速。");
    if (!o.session.connected || !o.session.proxy) throw new Error("请先连接一条线路，再测试当前资源池。");
    const pool = o.session.policy?.resourcePools.find(p => p.id === o.session.selectedPoolId);
    if (!pool?.routes.length) throw new Error("所选资源池没有可测试线路。");
    const run = { id: crypto.randomUUID(), epoch: o.generation, base: o.session.proxy, routeId: o.session.activeRouteId,
      server: o.preferences.serverAddress, poolId: pool.id, routeIds: [...pool.routes], done: 0, total: pool.routes.length,
      tabId: null, pending: null, temporary: null, cancelled: false };
    this.run = run;
    // Return promptly to the popup; state polling survives closing the popup.
    run.finished = this.execute(run).catch(() => {});
  }
  async execute(run) {
    const o = this.owner;
    try {
      await o.synchronize(run.epoch);
      if (!this.live(run)) return;
      const data = await o.request("/api/browser/direct/probes", { body: { poolId: run.poolId } });
      if (!this.live(run)) return;
      let probes = o.validateProbes(data, run), refreshedAt = o.now();
      const tab = await o.chrome.tabs.create({ url: "about:blank", active: false });
      run.tabId = tab.id;
      if (!this.live(run)) return;
      o.session.probeInterrupted = true; o.session.probeTabId = run.tabId; o.session.probeTabToken = run.id; await o.persist();
      for (let index = 0; index < probes.length; index++) {
        // Keep the existing primary binding alive during large/slow pools,
        // and refresh short-lived probe credentials without selecting a route.
        if (o.now() - refreshedAt >= 20000) {
          await o.synchronize(run.epoch);
          if (!this.live(run)) break;
          const fresh = await o.request("/api/browser/direct/probes", { body: { poolId: run.poolId } });
          if (!this.live(run)) break;
          probes = o.validateProbes(fresh, run); refreshedAt = o.now();
        }
        const probe = probes[index], endpoints = [run.base, ...probes.map(p => p.proxy)];
        if (!this.live(run) || !validUntil(probe.proxy.expiresAt, o.now())) break;
        let result;
        // Chrome shares proxy authentication caches per authority. Never test
        // conflicting accounts at one endpoint while another account is active.
        if (endpoints.some(other => sameEndpoint(other, probe.proxy) && !sameCredentials(other, probe.proxy))) {
          result = { status: "skipped", error: "同一代理地址存在不同认证账号，已跳过以保持当前连接。" };
        } else {
          const scopedProbe = { ...probe.proxy, probeToken: run.id };
          run.temporary = o.proxyConfiguration(run.base, run.server, scopedProbe);
          await o.setProxy(run.base, run.server, scopedProbe);
          if (!this.live(run)) break;
          result = await this.one(run, probe);
        }
        if (!this.live(run)) break;
        o.session.latencies ||= {};
        o.session.latencies[probe.routeId] = { ...result, measuredAt: new Date(o.now()).toISOString() };
        run.done++; await o.persist();
      }
    } catch (error) {
      if (run.epoch === o.generation && !run.cancelled) {
        if (error?.authenticationRejected) await o.handleFailure(error);
        else { o.session.message = "测速未完成，请同步配置后重试。飞书登录已保留。"; await o.persist(); }
      }
    } finally {
      run.pending?.finish({ status: "skipped", error: "测速已停止。" });
      if (run.tabId !== null) await o.chrome.tabs.remove(run.tabId).catch(() => {});
      let cleanupSucceeded = true;
      // Restore only our own exact temporary PAC under the original session.
      if (run.temporary && run.epoch === o.generation && o.session.connected && o.session.proxy === run.base) {
        const current = await o.chrome.proxy.settings.get({ incognito: false }).catch(() => null);
        if (current?.levelOfControl === "controlled_by_this_extension" && current.value?.pacScript?.data === run.temporary.pacScript.data) {
          try {
            if (!validUntil(o.session.policy?.expiresAt, o.now())) throw new Error("expired");
            await o.setProxy(run.base, run.server);
          } catch {
            // A failed restoration must not leave a hidden test route behind.
            cleanupSucceeded = false;
            try {
              await o.clearProxy(); cleanupSucceeded = true;
              o.session.connected = false; o.session.proxy = null; o.session.activeRouteId = "";
              o.session.message = "测速结束后未能恢复代理，已安全断开。飞书登录已保留，请重新连接。";
            } catch {
              o.session.message = "测速结束后代理恢复失败，请检查扩展权限并断开连接。";
            }
          }
        } else if (!current) {
          cleanupSucceeded = false;
        }
      }
      try {
        if (run.epoch === o.generation) { o.session.probeInterrupted = !cleanupSucceeded; o.session.probeTabId = null; o.session.probeTabToken = null; await o.persist(); }
      } finally {
        if (this.run === run) this.run = null;
      }
    }
  }
  async one(run, probe) {
    const o = this.owner;
    const url = `https://${PROBE_HOST}/generate_204?relay_probe=${run.id}.${crypto.randomUUID()}`;
    return new Promise(resolve => {
      const pending = { url, probe, requestId: null, started: this.clock(), attempts: 0, finish: null };
      const timer = setTimeout(() => pending.finish({ status: "timeout", error: "HTTPS 探测超时。" }), this.timeout);
      pending.finish = result => {
        if (run.pending !== pending) return;
        clearTimeout(timer); run.pending = null; resolve(result);
      };
      run.pending = pending;
      // Register tab and nonce before navigation can emit authentication events.
      Promise.resolve().then(() => o.chrome.tabs.update(run.tabId, { url })).catch(() => pending.finish({ status: "failed", error: "无法打开探测请求。" }));
    });
  }
  observeStart(details) {
    const run = this.run;
    if (!run || details.tabId !== run.tabId) return false;
    const p = run.pending;
    if (p && details.url === p.url && details.type === "main_frame" && this.live(run)) {
      p.requestId = String(details.requestId); p.started = this.clock();
    } else if (p && details.type === "main_frame") p.finish({ status: "failed", error: "探测地址发生重定向。" });
    return true;
  }
  observeResult(details) {
    const run = this.run;
    if (!run || details.tabId !== run.tabId) return false;
    const p = run.pending;
    if (!p || String(details.requestId) !== p.requestId || details.url !== p.url || !this.live(run)) return true;
    if (details.statusCode === 204 && !details.fromCache) {
      if (p.verifying) return true;
      p.verifying = true;
      const delayMs = Math.max(1, Math.round(this.clock() - p.started));
      this.owner.chrome.proxy.settings.get({ incognito: false }).then(current => {
        if (run.pending !== p || !this.live(run)) return;
        const owned = current.levelOfControl === "controlled_by_this_extension" && current.value?.pacScript?.data === run.temporary?.pacScript.data;
        p.finish(owned ? { status: "ok", delayMs } : { status: "skipped", error: "代理设置已变化，未记录此延迟。" });
      }, () => p.finish({ status: "skipped", error: "无法确认探测代理，未记录此延迟。" }));
    }
    else if (details.error) p.finish({ status: "failed", error: /^net::ERR_[A-Z_]+$/.test(details.error) ? details.error : "HTTPS 访问失败。" });
    else if (details.statusCode) p.finish({ status: "failed", error: `HTTPS 探测返回 ${details.statusCode}。` });
    return true;
  }
  credentials(details) {
    const run = this.run;
    if (!run || details.tabId !== run.tabId) return null;
    const p = run.pending, proxy = p?.probe.proxy;
    if (!p || !this.live(run) || !validUntil(proxy.expiresAt, this.owner.now()) || !details.isProxy || details.url !== p.url
        || String(details.requestId) !== p.requestId || String(details.challenger?.host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "") !== proxy.host
        || Number(details.challenger?.port) !== proxy.port || !["http", "https"].includes(proxy.scheme) || (!proxy.username && !proxy.password)) return {};
    return ++p.attempts > 2 ? { cancel: true } : { authCredentials: { username: proxy.username, password: proxy.password } };
  }
  tabRemoved(tabId) { if (this.run?.tabId === tabId) this.cancel(); }
  cancel() {
    const run = this.run;
    if (!run) return Promise.resolve();
    run.cancelled = true; run.pending?.finish({ status: "skipped", error: "测速已停止。" });
    return run.finished;
  }
}

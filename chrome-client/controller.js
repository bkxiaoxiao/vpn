import { PoolLatency, PROBE_HOST } from "./latency.js";
import { createToolbarIcons } from "./toolbar.js";

export const DEFAULT_SERVER = "https://vpn-243359801139.asia-east1.run.app";
export const SESSION_KEY = "relayBrowserSession";
export const PREFERENCES_KEY = "relayBrowserPreferences";
export const ALARM = "relay-browser-maintenance";

export class ClientFailure extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
  get authenticationRejected() { return this.status === 401 || this.status === 403; }
}

const normalizeHost = value => String(value || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
const future = (value, now) => typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) > now;
const emptySession = () => ({ token: null, name: "未登录", deviceId: null, expiresAt: null, policy: null,
  selectedPoolId: "", selectedRouteId: "", activeRouteId: "", proxy: null, connected: false,
  connectionStatus: "unknown", lastNetworkError: "", latencies: {}, probeInterrupted: false, probeTabId: null, probeTabToken: null,
  message: "请通过飞书登录，同步管理员分配的线路。" });
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function serverURL(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { throw new ClientFailure("请输入有效的 HTTPS 企业服务地址。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new ClientFailure("企业服务地址须为 HTTPS 域名，不包含账号、路径或查询参数。");
  return url.origin;
}

export function validatePolicy(data, now = Date.now()) {
  if (data?.mode !== "direct" || data?.authentication !== "feishu" || !Number.isSafeInteger(data.revision) || data.revision < 1 || !future(data.expiresAt, now)
      || !Array.isArray(data.routes) || !Array.isArray(data.resourcePools)) throw new ClientFailure("服务返回的授权配置无效，请重新同步。");
  const ids = new Set();
  const routes = data.routes.map(route => {
    if (!route || typeof route.id !== "string" || !route.id || ids.has(route.id) || typeof route.name !== "string" || !route.name)
      throw new ClientFailure("线路标识无效或重复，请管理员检查配置。");
    ids.add(route.id);
    return { id: route.id, name: route.name, protocol: String(route.protocol || ""), ...(route.scheme ? { scheme: String(route.scheme) } : {}) };
  });
  const poolIds = new Set();
  const covered = new Set();
  const resourcePools = data.resourcePools.map(pool => {
    if (!pool || typeof pool.id !== "string" || !pool.id || poolIds.has(pool.id) || typeof pool.name !== "string" || !pool.name
        || !Array.isArray(pool.routes) || !pool.routes.length || new Set(pool.routes).size !== pool.routes.length || pool.routes.some(id => !ids.has(id)))
      throw new ClientFailure("资源池包含无效或未授权线路，请重新同步。");
    poolIds.add(pool.id); pool.routes.forEach(id => covered.add(id));
    return { id: pool.id, name: pool.name, routes: [...pool.routes] };
  });
  if (covered.size !== ids.size) throw new ClientFailure("资源池线路信息不完整，请重新同步。");
  const connection = data.connection || {};
  if (connection.enabled && (!ids.has(connection.routeId) || typeof connection.fingerprint !== "string" || !connection.fingerprint))
    throw new ClientFailure("服务返回的连接不属于当前授权线路。");
  return { mode: "direct", authentication: "feishu", revision: data.revision, expiresAt: data.expiresAt, deviceId: data.deviceId,
    routes, resourcePools, excludedRoutes: (Array.isArray(data.excludedRoutes) ? data.excludedRoutes : []).map(r => ({ name: String(r.name || "线路"), reason: String(r.reason || "当前不可用") })),
    connection: { enabled: connection.enabled === true, ready: connection.ready === true, routeId: connection.routeId || "", fingerprint: connection.fingerprint || "" } };
}

export function validateProxy(value, policy, now = Date.now()) {
  const allowed = new Set(["scheme", "host", "port", "username", "password", "fingerprint", "expiresAt"]);
  if (value && Object.keys(value).some(key => !allowed.has(key))) throw new ClientFailure("代理包含 Chrome 无法应用的附加参数，请管理员检查节点。");
  if (!["http", "https", "socks4", "socks5"].includes(value?.scheme) || typeof value.host !== "string" || !value.host || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
      || value.username !== undefined && typeof value.username !== "string" || value.password !== undefined && typeof value.password !== "string" || !future(value.expiresAt, now))
    throw new ClientFailure("未获得有效的 Chrome 直连代理配置，请重试。");
  const host = normalizeHost(value.host);
  if (host.includes(":")) { try { new URL(`http://[${host}]/`); } catch { throw new ClientFailure("代理 IPv6 地址无效。"); } }
  if ((!/^[a-z0-9.-]+$/.test(host) && !/^[a-f0-9:]+$/.test(host)) || host.includes("..") || !policy.connection.enabled || !policy.connection.ready
      || typeof value.fingerprint !== "string" || !value.fingerprint || value.fingerprint !== policy.connection.fingerprint)
    throw new ClientFailure("代理节点与授权配置不一致，请重新同步。");
  const username = value.username || "", password = value.password || "";
  if (value.scheme.startsWith("socks") && (username || password)) throw new ClientFailure("Chrome 不支持 SOCKS 用户名密码认证。");
  return { scheme: value.scheme, host, port: value.port, username, password, fingerprint: value.fingerprint, expiresAt: value.expiresAt };
}

export function proxyConfig(proxy, server, extensionId, probe) {
  const direct = [new URL(server).hostname, "accounts.feishu.cn", "open.feishu.cn", `${extensionId}.chromiumapp.org`];
  const marker = `// Relay browser direct proxy ${extensionId}\n// Binding ${JSON.stringify(proxy.fingerprint || "")}`;
  const authority = proxy.host.includes(":") ? `[${proxy.host}]:${proxy.port}` : `${proxy.host}:${proxy.port}`;
  const scheme = { http: "PROXY", https: "HTTPS", socks4: "SOCKS4", socks5: "SOCKS5" }[proxy.scheme];
  if (!scheme) throw new ClientFailure("Chrome 不支持此代理协议。");
  const probeAuthority = probe && (probe.host.includes(":") ? `[${probe.host}]:${probe.port}` : `${probe.host}:${probe.port}`);
  const probeScheme = probe && { http: "PROXY", https: "HTTPS", socks4: "SOCKS4", socks5: "SOCKS5" }[probe.scheme];
  if (probe && !probeScheme) throw new ClientFailure("不支持此测速代理协议。");
  const probeRule = probe ? `  // Relay latency probe ${JSON.stringify(probe.probeToken || "")}\n  if (host.toLowerCase() === ${JSON.stringify(PROBE_HOST)}) return ${JSON.stringify(`${probeScheme} ${probeAuthority}`)};\n` : "";
  return { mode: "pac_script", pacScript: { mandatory: true, data: `${marker}\nfunction FindProxyForURL(url, host) {\n${probeRule}  var direct = ${JSON.stringify(direct)};\n  for (var i = 0; i < direct.length; i++) if (host.toLowerCase() === direct[i]) return "DIRECT";\n  return ${JSON.stringify(`${scheme} ${authority}`)};\n}` } };
}

export class BrowserController {
  // Worker fetch requires its global receiver; storing the bare function and
  // calling this.fetcher() instead throws Illegal invocation before networking.
  constructor(chromeAPI, { fetcher = (...args) => globalThis.fetch(...args), now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), iconFactory = createToolbarIcons } = {}) {
    this.chrome = chromeAPI; this.fetcher = fetcher; this.now = now; this.sleep = sleep; this.iconFactory = iconFactory;
    this.session = emptySession(); this.preferences = null; this.generation = 0; this.busy = false; this.initializing = null;
    this.authAttempts = new Map(); this.navigationRequests = new Map(); this.maintenanceRunning = false;
    this.latency = new PoolLatency(this);
  }
  initialize() {
    return this.initializing ||= (async () => {
      await this.chrome.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
      const local = await this.chrome.storage.local.get(PREFERENCES_KEY);
      const saved = local[PREFERENCES_KEY];
      this.preferences = { serverAddress: saved?.serverAddress ? serverURL(saved.serverAddress) : DEFAULT_SERVER,
        installationId: /^[A-Za-z0-9-]{36}$/.test(saved?.installationId || "") ? saved.installationId : crypto.randomUUID() };
      await this.chrome.storage.local.set({ [PREFERENCES_KEY]: this.preferences });
      const cached = (await this.chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
      if (cached?.token && typeof cached.token === "string") this.session = { ...emptySession(), ...cached };
      if (!this.session.token) await this.clearProxy();
      else if (this.session.policy && this.session.policy.mode !== "direct") {
        await this.clearProxy(); this.session.connected = false; this.session.proxy = null;
        this.session.activeRouteId = ""; this.session.policy = null; this.session.selectedPoolId = ""; this.session.selectedRouteId = "";
        this.session.message = "已升级为纯扩展直连，登录已保留，请同步并选择兼容节点后连接。";
      } else if (this.session.connected && (!this.session.proxy || !this.session.policy || !future(this.session.policy.expiresAt, this.now()))) {
        await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = "";
        this.session.message = "配置授权已过期，登录已保留，请同步后重新连接。";
      }
      if (this.session.probeInterrupted) {
        const current = await this.chrome.proxy.settings.get({ incognito: false });
        if (this.session.connected && this.session.proxy && current.levelOfControl === "controlled_by_this_extension"
            && current.value?.pacScript?.data?.includes("// Relay latency probe")) await this.setProxy(this.session.proxy);
        if (Number.isInteger(this.session.probeTabId)) {
          const tab = await this.chrome.tabs.get(this.session.probeTabId).catch(() => null);
          let ownTab = tab?.url === "about:blank";
          try { const url = new URL(tab?.url); ownTab ||= url.hostname === PROBE_HOST && url.pathname === "/generate_204" && this.session.probeTabToken && url.searchParams.get("relay_probe")?.startsWith(this.session.probeTabToken + "."); } catch {}
          if (ownTab) await this.chrome.tabs.remove(this.session.probeTabId).catch(() => {});
        }
        this.session.probeInterrupted = false; this.session.probeTabId = null; this.session.probeTabToken = null;
      }
      if (this.session.connected && !cached?.connectionStatus) this.session.message = this.connectionMessage();
      await this.persist();
      await this.chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    })();
  }
  async persist() { await this.chrome.storage.session.set({ [SESSION_KEY]: this.session }); await this.refreshToolbarIcon(); }
  refreshToolbarIcon() {
    if (!this.chrome.action?.setIcon) return Promise.resolve();
    // Serialize icon updates so a delayed ownership check cannot turn the icon
    // green again after a disconnect or logout.
    return this.toolbarUpdate = (this.toolbarUpdate || Promise.resolve()).catch(() => {}).then(async () => {
      const eligible = () => this.session.connected && this.session.connectionStatus === "verified" && this.session.proxy
        && future(this.session.policy?.expiresAt, this.now());
      let active = false;
      if (eligible()) {
        const current = await this.chrome.proxy.settings.get({ incognito: false });
        active = Boolean(eligible() && current.levelOfControl === "controlled_by_this_extension"
          && [this.proxyConfiguration(this.session.proxy).pacScript.data, this.latency.run?.temporary?.pacScript.data].includes(current.value?.pacScript?.data));
      }
      if (this.toolbarIconState === active) return;
      const imageData = this.iconFactory(active);
      if (!imageData) return;
      await this.chrome.action.setIcon({ imageData }); this.toolbarIconState = active;
      await this.chrome.action.setTitle?.({ title: active ? "Relay · 线路已验证" : "Relay · 未连接或线路尚未验证" });
    }).catch(() => {});
  }
  async request(path, { body, token = this.session.token, timeout = 20000, serverAddress = this.preferences.serverAddress } = {}) {
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try { response = await this.fetcher(serverAddress + path, { method: body === undefined ? "GET" : "POST", headers,
      credentials: "omit", cache: "no-store", redirect: "error", ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) }); }
    catch { throw new ClientFailure("暂时无法连接企业服务，请检查网络后重试。"); }
    let data;
    try { data = await response.json(); } catch { throw new ClientFailure("企业服务返回了无效数据，请重试。"); }
    if (!response.ok) throw new ClientFailure(typeof data?.error === "string" ? data.error : "企业服务请求失败，请重试。", response.status);
    return data;
  }
  async clearProxy() {
    // clear() removes this extension's own setting. Never write a guessed old
    // snapshot or DIRECT over another extension / enterprise policy.
    await this.chrome.proxy.settings.clear({ scope: "regular_only" });
  }
  async clearMatchingProxy(proxy, serverAddress) {
    const current = await this.chrome.proxy.settings.get({ incognito: false });
    if (current.levelOfControl === "controlled_by_this_extension" && current.value?.pacScript?.data === proxyConfig(proxy, serverAddress, this.chrome.runtime.id).pacScript.data)
      await this.clearProxy();
  }
  proxyConfiguration(proxy, serverAddress = this.preferences.serverAddress, probe) { return proxyConfig(proxy, serverAddress, this.chrome.runtime.id, probe); }
  async setProxy(proxy, serverAddress = this.preferences.serverAddress, probe) {
    const value = this.proxyConfiguration(proxy, serverAddress, probe);
    const current = await this.chrome.proxy.settings.get({ incognito: false });
    if (!["controllable_by_this_extension", "controlled_by_this_extension"].includes(current.levelOfControl))
      throw new ClientFailure("Chrome 代理正由其他扩展或企业策略控制，请先解除冲突。");
    await this.chrome.proxy.settings.set({ scope: "regular_only", value });
    const applied = await this.chrome.proxy.settings.get({ incognito: false });
    if (applied.levelOfControl !== "controlled_by_this_extension" || applied.value?.pacScript?.data !== value.pacScript.data)
      throw new ClientFailure("未能确认 Chrome 代理设置，请重试。");
  }
  async lock(message) {
    this.generation++; this.authAttempts.clear(); this.navigationRequests.clear();
    this.latency.cancel();
    this.session = emptySession(); this.session.message = message;
    try { await this.clearProxy(); } catch { this.session.message += " 请检查 Chrome 扩展代理权限。"; }
    await this.persist();
  }
  async handleFailure(error) {
    if (error instanceof ClientFailure && error.authenticationRejected) { await this.lock(error.message + " 请重新通过飞书登录。"); return; }
    if (error instanceof ClientFailure && error.status === 409) {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.policy = null;
    } else if (this.session.policy && Date.parse(this.session.policy.expiresAt) <= this.now()) {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null;
    }
    this.session.message = (error instanceof Error ? error.message : "操作未完成，请重试。") + (this.session.token ? " 登录已保留，可直接重试。" : "");
    await this.persist();
  }
  async action(fn) {
    await this.initialize();
    if (this.busy || this.latency.running) throw new ClientFailure("另一项操作正在进行，请稍候或先断开连接以停止测速。");
    const epoch = this.generation; this.busy = true;
    try { await fn(epoch); } catch (error) { if (epoch === this.generation) await this.handleFailure(error); }
    finally { if (epoch === this.generation) this.busy = false; }
    return this.publicState();
  }
  requireSession() { if (!this.session.token) throw new ClientFailure("请先通过飞书登录。", 401); }
  async login(address) {
    return this.action(async epoch => {
      if (this.session.token) return;
      this.preferences.serverAddress = serverURL(address || this.preferences.serverAddress);
      const serverAddress = this.preferences.serverAddress;
      await this.chrome.storage.local.set({ [PREFERENCES_KEY]: this.preferences });
      this.session.message = "正在打开飞书登录，请在登录窗口完成认证…"; await this.persist();
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      const start = await this.request("/api/browser/auth/start", { token: null, body: { challenge, installationId: this.preferences.installationId,
        deviceName: "Chrome 企业浏览器", extensionId: this.chrome.runtime.id } });
      const authorization = new URL(start.authorizationURL);
      if (authorization.origin !== this.preferences.serverAddress || authorization.pathname !== "/auth/desktop/start" || authorization.hash || authorization.username || authorization.password
          || typeof start.transactionId !== "string" || !start.transactionId) throw new ClientFailure("登录地址与企业服务不匹配。");
      const raw = await this.chrome.identity.launchWebAuthFlow({ url: authorization.href, interactive: true });
      if (epoch !== this.generation) return;
      let callback;
      try { callback = new URL(raw); } catch { throw new ClientFailure("登录已取消，可以重新发起。"); }
      const expected = new URL(this.chrome.identity.getRedirectURL("auth/callback"));
      if (callback.origin !== expected.origin || callback.pathname !== expected.pathname || callback.hash || callback.username || callback.password
          || callback.searchParams.getAll("ticket").length !== 1 || callback.searchParams.getAll("transaction").length !== 1
          || callback.searchParams.get("transaction") !== start.transactionId || (callback.searchParams.get("ticket") || "").length < 20)
        throw new ClientFailure("登录回调不匹配，请重新发起。");
      const result = await this.request("/api/browser/auth/exchange", { token: null, body: { ticket: callback.searchParams.get("ticket"), verifier, transactionId: start.transactionId } });
      if (epoch !== this.generation) {
        if (result?.token) await this.request("/api/browser/logout", { token: result.token, serverAddress, body: {}, timeout: 3000 }).catch(() => {});
        return;
      }
      if (result?.authentication !== "feishu" || typeof result.token !== "string" || !result.token || !future(result.expiresAt, this.now()))
        throw new ClientFailure("未获得有效的飞书登录会话。");
      this.session.token = result.token; this.session.name = String(result.name || "企业员工"); this.session.deviceId = result.deviceId; this.session.expiresAt = result.expiresAt;
      this.session.message = "飞书登录成功，正在同步企业线路…"; await this.persist();
      await this.synchronize(epoch);
    });
  }
  async renew(epoch) {
    this.requireSession();
    const status = await this.request("/api/browser/session/renew", { body: {} });
    if (epoch !== this.generation) return false;
    if (status.authentication !== "feishu" || !future(status.expiresAt, this.now()) || status.deviceId !== this.session.deviceId)
      throw new ClientFailure("服务返回的会话信息无效，请重试。");
    this.session.expiresAt = status.expiresAt; return true;
  }
  acceptPolicy(data) {
    const policy = validatePolicy(data, this.now());
    if (policy.deviceId !== this.session.deviceId) throw new ClientFailure("配置设备身份不匹配，请重新同步。");
    this.session.policy = policy;
    const pool = policy.resourcePools.find(p => p.id === this.session.selectedPoolId) || policy.resourcePools[0];
    this.session.selectedPoolId = pool?.id || "";
    if (!pool?.routes.includes(this.session.selectedRouteId)) this.session.selectedRouteId = pool?.routes[0] || "";
    return policy;
  }
  async synchronize(epoch) {
    if (!await this.renew(epoch)) return;
    const data = await this.request("/api/browser/direct/policy");
    if (epoch !== this.generation) return;
    const policy = this.acceptPolicy(data);
    if (this.session.connected && (!policy.connection.enabled || !policy.connection.ready || !this.session.proxy
        || policy.connection.routeId !== this.session.activeRouteId || !policy.routes.some(route => route.id === this.session.activeRouteId))) {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = "";
      this.session.message = "服务端连接授权已变更，请确认线路后重新连接。";
    } else if (this.session.connected && this.session.proxy.fingerprint !== policy.connection.fingerprint) {
      await this.applyDirect("connect", this.session.activeRouteId, epoch);
      if (epoch !== this.generation) return;
      this.session.message = "节点配置已更新，已应用最新代理参数。";
    } else {
      if (this.session.connected) {
        const pool = policy.resourcePools.find(p => p.id === this.session.selectedPoolId);
        if (pool?.routes.includes(this.session.activeRouteId)) this.session.selectedRouteId = this.session.activeRouteId;
      }
      this.session.message = this.session.connected ? this.connectionMessage() : policy.routes.length ? `配置 v${policy.revision} 已同步，可以连接。` : "飞书登录成功，请管理员分配并发布可用线路。";
    }
    await this.persist();
  }
  async sync() { return this.action(epoch => this.synchronize(epoch)); }
  async choosePool(id) {
    return this.action(async () => {
      this.requireSession(); const pool = this.session.policy?.resourcePools.find(p => p.id === id);
      if (!pool) throw new ClientFailure("资源池不存在或未授权。");
      this.session.selectedPoolId = id;
      if (!pool.routes.includes(this.session.selectedRouteId)) this.session.selectedRouteId = pool.routes[0];
      this.session.message = "已筛选资源池；当前连接保持原线路。"; await this.persist();
    });
  }
  async applyDirect(command, routeId, epoch) {
    const token = this.session.token, serverAddress = this.preferences.serverAddress;
    let committed = false, installedProxy;
    try {
      const result = await this.request(`/api/browser/direct/${command}`, { token, serverAddress, body: { routeId } });
      if (epoch !== this.generation) return;
      const policy = this.acceptPolicy(result);
      if (policy.connection.routeId !== routeId) throw new ClientFailure("服务返回的节点与所选线路不一致，请重试。");
      installedProxy = validateProxy(result.proxy, policy, this.now());
      // Chrome may challenge for proxy authentication as soon as settings.set
      // resolves, before any ordinary navigation finishes.
      this.navigationRequests.clear();
      this.session.connectionStatus = "unknown"; this.session.lastNetworkError = "";
      this.session.proxy = installedProxy; this.session.connected = true; await this.persist();
      if (epoch !== this.generation) return;
      await this.setProxy(installedProxy, serverAddress);
      if (epoch !== this.generation) return;
      this.session.activeRouteId = routeId; this.authAttempts.clear(); await this.persist(); committed = true;
    } finally {
      if (!committed) {
        if (installedProxy) await this.clearMatchingProxy(installedProxy, serverAddress).catch(() => {});
        if (epoch === this.generation) {
          // A failed switch must not leave the prior node silently active after
          // the server has recorded a different binding.
          await this.clearProxy().catch(() => {});
          this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = ""; await this.persist();
        }
        await this.request("/api/browser/direct/disconnect", { token, serverAddress, body: {}, timeout: 3000 }).catch(() => {});
      }
    }
  }
  async connect() {
    return this.action(async epoch => {
      if (this.session.connected) return;
      this.requireSession(); await this.synchronize(epoch); if (epoch !== this.generation) return;
      const routeId = this.session.selectedRouteId;
      if (!this.session.policy?.routes.some(route => route.id === routeId)) throw new ClientFailure("请先选择已授权线路。");
      this.session.message = "正在应用所选直连代理…"; await this.persist();
      await this.applyDirect("connect", routeId, epoch);
      if (epoch !== this.generation) return;
      this.session.message = this.connectionMessage(); await this.persist();
    });
  }
  async chooseRoute(routeId) {
    return this.action(async epoch => {
      this.requireSession();
      const pool = this.session.policy?.resourcePools.find(p => p.id === this.session.selectedPoolId);
      if (!pool?.routes.includes(routeId)) throw new ClientFailure("该线路不属于所选资源池。");
      if (!this.session.connected) { this.session.selectedRouteId = routeId; await this.persist(); return; }
      if (!await this.renew(epoch)) return;
      await this.applyDirect("select", routeId, epoch);
      if (epoch !== this.generation) return;
      this.session.selectedRouteId = routeId; this.session.message = "线路已切换。" + this.connectionMessage(); await this.persist();
    });
  }
  async disconnect() {
    await this.latency.cancel();
    return this.action(async () => {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = ""; this.authAttempts.clear(); this.navigationRequests.clear();
      this.session.message = "已断开，Chrome 已恢复原有代理设置。"; await this.persist();
      if (this.session.token) await this.request("/api/browser/direct/disconnect", { body: {}, timeout: 3000 });
    });
  }
  async logout() {
    await this.initialize(); const token = this.session.token; this.busy = false;
    // Drain an in-flight Chrome settings.set before the final clear, so a
    // delayed probe callback cannot re-enable the proxy after logout.
    await this.latency.cancel();
    await this.lock("已退出飞书登录，浏览器代理已恢复。");
    if (token) await this.request("/api/browser/logout", { token, body: {}, timeout: 3000 }).catch(() => {});
    return this.publicState();
  }
  async maintain() {
    await this.initialize(); if (!this.session.token || this.busy || this.latency.running || this.maintenanceRunning) return;
    const epoch = this.generation; this.maintenanceRunning = true;
    try { await this.synchronize(epoch); } catch (error) { if (epoch === this.generation) await this.handleFailure(error); }
    finally { this.maintenanceRunning = false; }
  }
  async restart() {
    await this.initialize(); await this.lock("浏览器已重新启动，请通过飞书登录。");
  }
  async proxyCredentials(details) {
    await this.initialize();
    const probeCredentials = this.latency.credentials(details);
    if (probeCredentials !== null) return probeCredentials;
    const proxy = this.session.proxy;
    if (!this.session.connected || !proxy || !this.session.token || !this.session.policy || Date.parse(this.session.policy.expiresAt) <= this.now()
        || !["http", "https"].includes(proxy.scheme) || (!proxy.username && !proxy.password)
        || !details.isProxy || normalizeHost(details.challenger?.host) !== proxy.host || Number(details.challenger?.port) !== proxy.port) return {};
    const key = String(details.requestId);
    const count = (this.authAttempts.get(key) || 0) + 1;
    this.authAttempts.set(key, count);
    if (this.authAttempts.size > 1000) this.authAttempts.delete(this.authAttempts.keys().next().value);
    return count > 2 ? { cancel: true } : { authCredentials: { username: proxy.username, password: proxy.password } };
  }
  finishRequest(id) { this.authAttempts.delete(String(id)); }
  connectionMessage() {
    if (this.session.connectionStatus === "verified") return "已通过普通网页访问验证，飞书授权保持有效。";
    if (this.session.connectionStatus === "failed") return `代理隧道连接失败（${this.session.lastNetworkError}），请切换线路或联系管理员检查供应商节点。飞书登录已保留。`;
    return "代理设置已应用，请打开或刷新普通网页验证线路；此状态不代表节点已连通。";
  }
  async observeNavigationStart(details) {
    await this.initialize();
    if (this.latency.observeStart(details)) return;
    if (details.type !== "main_frame" || details.tabId < 0 || !this.session.connected || !this.session.proxy || !this.session.token
        || !future(this.session.policy?.expiresAt, this.now())) return;
    let url;
    try { url = new URL(details.url); } catch { return; }
    const bypass = [new URL(this.preferences.serverAddress).hostname, "accounts.feishu.cn", "open.feishu.cn", `${this.chrome.runtime.id}.chromiumapp.org`];
    if (!["http:", "https:"].includes(url.protocol) || bypass.includes(url.hostname.toLowerCase())) return;
    // Keep only an ephemeral request binding, never browsing URLs or page data.
    this.navigationRequests.set(String(details.requestId), { epoch: this.generation, routeId: this.session.activeRouteId, fingerprint: this.session.proxy.fingerprint });
    if (this.navigationRequests.size > 200) this.navigationRequests.delete(this.navigationRequests.keys().next().value);
  }
  async observeNavigationResult(details) {
    await this.initialize();
    if (this.latency.observeResult(details)) return;
    const key = String(details.requestId), binding = this.navigationRequests.get(key);
    this.navigationRequests.delete(key);
    if (!binding || !this.session.connected || !this.session.token || binding.epoch !== this.generation
        || binding.routeId !== this.session.activeRouteId || binding.fingerprint !== this.session.proxy?.fingerprint
        || !future(this.session.policy?.expiresAt, this.now())) return;
    const proxyErrors = ["net::ERR_TUNNEL_CONNECTION_FAILED", "net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_PROXY_AUTH_UNSUPPORTED",
      "net::ERR_PROXY_AUTH_REQUESTED", "net::ERR_NO_SUPPORTED_PROXIES", "net::ERR_SOCKS_CONNECTION_FAILED", "net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE",
      "net::ERR_HTTPS_PROXY_TUNNEL_RESPONSE_REDIRECT", "net::ERR_PROXY_CERTIFICATE_INVALID"];
    const failed = proxyErrors.includes(details.error);
    if (!failed && (details.error || details.fromCache || !(details.statusCode >= 200 && details.statusCode < 400))) return;
    const proxy = this.session.proxy, current = await this.chrome.proxy.settings.get({ incognito: false });
    if (binding.epoch !== this.generation || proxy !== this.session.proxy || !this.session.connected
        || current.levelOfControl !== "controlled_by_this_extension"
        || current.value?.pacScript?.data !== proxyConfig(proxy, this.preferences.serverAddress, this.chrome.runtime.id).pacScript.data) return;
    this.session.connectionStatus = failed ? "failed" : "verified";
    this.session.lastNetworkError = failed ? details.error : "";
    this.session.message = this.connectionMessage(); await this.persist();
  }
  validateProbes(data, run) {
    if (data?.mode !== "direct" || data.authentication !== "feishu" || data.deviceId !== this.session.deviceId
        || data.revision !== this.session.policy?.revision || data.poolId !== run.poolId || !future(data.expiresAt, this.now())
        || !Array.isArray(data.proxies) || data.proxies.length !== run.routeIds.length) throw new ClientFailure("测速授权配置已变化，请重新同步。");
    const seen = new Set();
    return data.proxies.map(item => {
      if (!run.routeIds.includes(item.routeId) || seen.has(item.routeId)) throw new ClientFailure("测速包含未授权线路。");
      seen.add(item.routeId);
      const proxy = validateProxy(item.proxy, { connection: { enabled: true, ready: true, fingerprint: item.proxy?.fingerprint } }, this.now());
      if (Date.parse(proxy.expiresAt) > Date.parse(data.expiresAt)) throw new ClientFailure("测速凭据期限无效。");
      return { routeId: item.routeId, proxy };
    });
  }
  async testPool() {
    await this.latency.start();
    return this.publicState();
  }
  async publicState() {
    await this.initialize(); const s = this.session, policy = s.policy;
    return { serverAddress: this.preferences.serverAddress, authenticated: Boolean(s.token), name: s.name, busy: this.busy, connected: s.connected,
      message: s.message,
      connectionStatus: s.connected ? s.connectionStatus || "unknown" : "unknown",
      probing: this.latency.running, probeProgress: this.latency.progress, latencies: s.latencies || {},
      revision: policy?.revision || null, resourcePools: policy?.resourcePools || [], routes: policy?.routes || [],
      excludedRoutes: policy?.excludedRoutes || [], mode: "direct",
      selectedPoolId: s.selectedPoolId, selectedRouteId: s.selectedRouteId, activeRouteId: s.connected ? s.activeRouteId : "" };
  }
}

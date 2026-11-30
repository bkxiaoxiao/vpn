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
  selectedPoolId: "", selectedRouteId: "", activeRouteId: "", proxy: null, connected: false, message: "请通过飞书登录，同步管理员分配的线路。" });
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function serverURL(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { throw new ClientFailure("请输入有效的 HTTPS 企业服务地址。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new ClientFailure("企业服务地址须为 HTTPS 域名，不包含账号、路径或查询参数。");
  return url.origin;
}

export function validatePolicy(data, now = Date.now()) {
  if (data?.authentication !== "feishu" || !Number.isSafeInteger(data.revision) || data.revision < 1 || !future(data.expiresAt, now)
      || !Array.isArray(data.routes) || !Array.isArray(data.resourcePools)) throw new ClientFailure("服务返回的授权配置无效，请重新同步。");
  const ids = new Set();
  const routes = data.routes.map(route => {
    if (!route || typeof route.id !== "string" || !route.id || ids.has(route.id) || typeof route.name !== "string" || !route.name)
      throw new ClientFailure("线路标识无效或重复，请管理员检查配置。");
    ids.add(route.id);
    return { id: route.id, name: route.name, protocol: String(route.protocol || "") };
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
  const gateway = data.gateway || {};
  const connection = data.connection || {};
  if (connection.enabled && (!ids.has(connection.routeId) || typeof connection.leaseId !== "string" || !connection.leaseId))
    throw new ClientFailure("服务返回的连接不属于当前授权线路。");
  return { authentication: "feishu", revision: data.revision, expiresAt: data.expiresAt, deviceId: data.deviceId,
    routes, resourcePools, excludedRoutes: (Array.isArray(data.excludedRoutes) ? data.excludedRoutes : []).map(r => ({ name: String(r.name || "线路"), reason: String(r.reason || "当前不可用") })),
    gateway: { configured: gateway.configured === true, ready: gateway.ready === true, host: String(gateway.host || ""), port: Number(gateway.port || 0), lastSeen: gateway.lastSeen || null, error: String(gateway.error || "") },
    connection: { enabled: connection.enabled === true, ready: connection.ready === true, routeId: connection.routeId || "", leaseId: connection.leaseId || "" } };
}

export function validateProxy(value, policy, now = Date.now()) {
  if (value?.scheme !== "https" || typeof value.host !== "string" || !value.host || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
      || typeof value.username !== "string" || !value.username || typeof value.password !== "string" || !value.password || !future(value.expiresAt, now))
    throw new ClientFailure("未获得有效的 HTTPS 网关凭证，请重试。");
  const host = normalizeHost(value.host);
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..") || normalizeHost(policy.gateway.host) !== host || policy.gateway.port !== value.port)
    throw new ClientFailure("网关地址与授权配置不一致，请重新同步。");
  return { scheme: "https", host, port: value.port, username: value.username, password: value.password, expiresAt: value.expiresAt };
}

export function proxyConfig(proxy, server, extensionId) {
  const direct = [new URL(server).hostname, "accounts.feishu.cn", "open.feishu.cn", `${extensionId}.chromiumapp.org`];
  const marker = `// Relay browser proxy ${extensionId}\n// Lease ${JSON.stringify(proxy.leaseId || "")}`;
  return { mode: "pac_script", pacScript: { mandatory: true, data: `${marker}\nfunction FindProxyForURL(url, host) {\n  var direct = ${JSON.stringify(direct)};\n  for (var i = 0; i < direct.length; i++) if (host.toLowerCase() === direct[i]) return "DIRECT";\n  return ${JSON.stringify(`HTTPS ${proxy.host}:${proxy.port}`)};\n}` } };
}

export class BrowserController {
  constructor(chromeAPI, { fetcher = fetch, now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.chrome = chromeAPI; this.fetcher = fetcher; this.now = now; this.sleep = sleep;
    this.session = emptySession(); this.preferences = null; this.generation = 0; this.busy = false; this.initializing = null;
    this.authAttempts = new Map(); this.maintenanceRunning = false;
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
      else if (this.session.connected && (!this.session.proxy || !this.session.policy || Date.parse(this.session.policy.expiresAt) <= this.now())) {
        await this.clearProxy(); this.session.connected = false; this.session.proxy = null;
        this.session.message = "配置授权已过期，登录已保留，请同步后重新连接。";
      }
      await this.persist();
      await this.chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    })();
  }
  async persist() { await this.chrome.storage.session.set({ [SESSION_KEY]: this.session }); }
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
  async setProxy(proxy, serverAddress = this.preferences.serverAddress) {
    const value = proxyConfig(proxy, serverAddress, this.chrome.runtime.id);
    const current = await this.chrome.proxy.settings.get({ incognito: false });
    if (!["controllable_by_this_extension", "controlled_by_this_extension"].includes(current.levelOfControl))
      throw new ClientFailure("Chrome 代理正由其他扩展或企业策略控制，请先解除冲突。");
    await this.chrome.proxy.settings.set({ scope: "regular_only", value });
    const applied = await this.chrome.proxy.settings.get({ incognito: false });
    if (applied.levelOfControl !== "controlled_by_this_extension" || applied.value?.pacScript?.data !== value.pacScript.data)
      throw new ClientFailure("未能确认 Chrome 代理设置，请重试。");
  }
  async lock(message) {
    this.generation++; this.authAttempts.clear();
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
    if (this.busy) throw new ClientFailure("另一项操作正在进行，请稍候。");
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
    const data = await this.request("/api/browser/policy");
    if (epoch !== this.generation) return;
    const policy = this.acceptPolicy(data);
    if (this.session.connected && (!policy.connection.enabled || !this.session.proxy || this.session.proxy.leaseId !== policy.connection.leaseId
        || !policy.gateway.configured || normalizeHost(policy.gateway.host) !== this.session.proxy.host || policy.gateway.port !== this.session.proxy.port
        || !policy.routes.some(route => route.id === this.session.activeRouteId))) {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = "";
      this.session.message = "服务端连接授权已变更，请确认线路后重新连接。";
    } else if (this.session.connected && !policy.connection.ready) {
      this.session.message = "网关暂时未确认就绪，已保留有效连接，正在等待恢复。";
    } else {
      if (this.session.connected) {
        this.session.activeRouteId = policy.connection.routeId;
        const pool = policy.resourcePools.find(p => p.id === this.session.selectedPoolId);
        if (pool?.routes.includes(this.session.activeRouteId)) this.session.selectedRouteId = this.session.activeRouteId;
      }
      this.session.message = this.session.connected ? "连接正常，飞书授权已自动续期。" : policy.routes.length ? `配置 v${policy.revision} 已同步，可以连接。` : "飞书登录成功，请管理员分配并发布可用线路。";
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
  async waitReady(policy, routeId, epoch) {
    const deadline = this.now() + 15000;
    for (let attempt = 0; attempt < 15; attempt++) {
      if (epoch !== this.generation) return null;
      if (policy.connection.enabled && policy.connection.ready && policy.connection.routeId === routeId) return policy;
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(1000, remaining));
      if (epoch !== this.generation) return null;
      const next = await this.request("/api/browser/policy", { timeout: Math.max(1, deadline - this.now()) });
      if (epoch !== this.generation) return null;
      policy = this.acceptPolicy(next);
    }
    throw new ClientFailure("网关尚未确认所选线路，请稍后重试。");
  }
  async connect() {
    return this.action(async epoch => {
      if (this.session.connected) return;
      this.requireSession(); await this.synchronize(epoch); if (epoch !== this.generation) return;
      const routeId = this.session.selectedRouteId;
      if (!this.session.policy?.routes.some(route => route.id === routeId)) throw new ClientFailure("请先选择已授权线路。");
      this.session.message = "正在等待企业网关确认连接…"; await this.persist();
      const token = this.session.token, serverAddress = this.preferences.serverAddress;
      let committed = false, installedProxy;
      try {
        const result = await this.request("/api/browser/connect", { token, serverAddress, body: { routeId } });
        if (epoch !== this.generation) return;
        const initial = this.acceptPolicy(result);
        const proxy = validateProxy(result.proxy, initial, this.now());
        const ready = await this.waitReady(initial, routeId, epoch);
        if (!ready || epoch !== this.generation) return;
        if (normalizeHost(ready.gateway.host) !== proxy.host || ready.gateway.port !== proxy.port) throw new ClientFailure("网关地址已更新，请重新连接。");
        installedProxy = { ...proxy, leaseId: ready.connection.leaseId };
        // Make credentials available before Chrome emits a proxy challenge.
        this.session.proxy = installedProxy; this.session.connected = true; await this.persist();
        if (epoch !== this.generation) return;
        await this.setProxy(installedProxy, serverAddress);
        if (epoch !== this.generation) return;
        this.session.activeRouteId = routeId; this.authAttempts.clear();
        this.session.message = "已连接，仅当前 Chrome 配置文件的普通窗口使用企业代理。";
        await this.persist(); committed = true;
      } finally {
        if (!committed) {
          if (installedProxy) await this.clearMatchingProxy(installedProxy, serverAddress).catch(() => {});
          if (epoch === this.generation) { this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = ""; await this.persist(); }
          // The captured identity ensures a late operation cannot disconnect a
          // subsequent login or send its old token to a newly chosen server.
          await this.request("/api/browser/disconnect", { token, serverAddress, body: {}, timeout: 3000 }).catch(() => {});
        }
      }
    });
  }
  async chooseRoute(routeId) {
    return this.action(async epoch => {
      this.requireSession();
      const pool = this.session.policy?.resourcePools.find(p => p.id === this.session.selectedPoolId);
      if (!pool?.routes.includes(routeId)) throw new ClientFailure("该线路不属于所选资源池。");
      if (!this.session.connected) { this.session.selectedRouteId = routeId; await this.persist(); return; }
      if (!await this.renew(epoch)) return;
      const result = await this.request("/api/browser/select", { body: { routeId } });
      if (epoch !== this.generation) return;
      const policy = await this.waitReady(this.acceptPolicy(result), routeId, epoch);
      if (!policy || epoch !== this.generation) return;
      if (!this.session.proxy || this.session.proxy.leaseId !== policy.connection.leaseId) throw new ClientFailure("连接凭证已变化，请断开后重新连接。");
      this.session.selectedRouteId = routeId; this.session.activeRouteId = routeId; this.session.message = "线路已切换，仅影响本人的新请求。"; await this.persist();
    });
  }
  async disconnect() {
    return this.action(async () => {
      await this.clearProxy(); this.session.connected = false; this.session.proxy = null; this.session.activeRouteId = ""; this.authAttempts.clear();
      this.session.message = "已断开，Chrome 已恢复原有代理设置。"; await this.persist();
      if (this.session.token) await this.request("/api/browser/disconnect", { body: {}, timeout: 3000 });
    });
  }
  async logout() {
    await this.initialize(); const token = this.session.token; this.busy = false;
    await this.lock("已退出飞书登录，浏览器代理已恢复。");
    if (token) await this.request("/api/browser/logout", { token, body: {}, timeout: 3000 }).catch(() => {});
    return this.publicState();
  }
  async maintain() {
    await this.initialize(); if (!this.session.token || this.busy || this.maintenanceRunning) return;
    const epoch = this.generation; this.maintenanceRunning = true;
    try { await this.synchronize(epoch); } catch (error) { if (epoch === this.generation) await this.handleFailure(error); }
    finally { this.maintenanceRunning = false; }
  }
  async restart() {
    await this.initialize(); await this.lock("浏览器已重新启动，请通过飞书登录。");
  }
  async proxyCredentials(details) {
    await this.initialize();
    const proxy = this.session.proxy;
    if (!this.session.connected || !proxy || !this.session.token || !this.session.policy || Date.parse(this.session.policy.expiresAt) <= this.now()
        || !details.isProxy || normalizeHost(details.challenger?.host) !== proxy.host || Number(details.challenger?.port) !== proxy.port) return {};
    const key = String(details.requestId);
    const count = (this.authAttempts.get(key) || 0) + 1;
    this.authAttempts.set(key, count);
    if (this.authAttempts.size > 1000) this.authAttempts.delete(this.authAttempts.keys().next().value);
    return count > 2 ? { cancel: true } : { authCredentials: { username: proxy.username, password: proxy.password } };
  }
  finishRequest(id) { this.authAttempts.delete(String(id)); }
  async publicState() {
    await this.initialize(); const s = this.session, policy = s.policy;
    return { serverAddress: this.preferences.serverAddress, authenticated: Boolean(s.token), name: s.name, busy: this.busy, connected: s.connected,
      message: s.message, revision: policy?.revision || null, resourcePools: policy?.resourcePools || [], routes: policy?.routes || [],
      excludedRoutes: policy?.excludedRoutes || [], gateway: policy?.gateway || null,
      selectedPoolId: s.selectedPoolId, selectedRouteId: s.selectedRouteId, activeRouteId: s.connected ? s.activeRouteId : "" };
  }
}

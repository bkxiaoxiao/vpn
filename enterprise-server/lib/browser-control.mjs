import net from "node:net";
import { id, hash, text, fail, equal, now } from "./security.mjs";
import { isPublicIp } from "./subscriptions.mjs";
import { clientCompatibility, clientOutbound } from "./client-compatibility.mjs";
import { chromeProxy, chromeProxyIssue } from "./chrome-proxy.mjs";

export const CHROME_EXTENSION_ID = "lkajbjlcaenibabpgelakmiobigccegk";
export const browserPaths = /^\/api\/browser\/(?:auth\/(?:start|exchange)|session\/renew|policy|connect|select|disconnect|logout|direct\/(?:policy|connect|select|disconnect|probes))$/;
export function extensionIds(config) { return config.chromeExtensionIds || [CHROME_EXTENSION_ID]; }
export function trustedExtension(origin, config) {
  return extensionIds(config).some(value => origin === "chrome-extension://" + value);
}
const gatewayKey = "browserGateway";
const leaseLifetime = 90_000;
export class BrowserControl {
  constructor(db, vault, service, auth, config) { Object.assign(this, { db, vault, service, auth, config }); }
  status(record) {
    const ready = !!record?.enabled && !!record.ready && Date.now() - Date.parse(record.lastSeen || "") < 20_000;
    return { configured: !!record?.tokenHash, enabled: !!record?.enabled, ready,
      host: record?.host || "", port: record?.port || 443, lastSeen: record?.lastSeen || null,
      error: !record?.tokenHash ? "尚未配置浏览器代理网关" : !record.enabled ? "浏览器网关已停用" : !ready ? "等待浏览器网关连接或心跳恢复" : record.partialError ? "部分线路不可用，请检查网关核心兼容性" : "",
      extensionId: CHROME_EXTENSION_ID };
  }
  async publicStatus() { return this.status(await this.db.get("settings", gatewayKey)); }
  async save(body, actor) {
    const host = text(body.host, "代理网关域名", 253).toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || !host.includes(".") || host.includes("..") || /(?:^|\.)(?:localhost|local|internal)$/.test(host) || (net.isIP(host) && !isPublicIp(host))) fail("请填写公网代理网关域名");
    const port = Number(body.port || 443);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof body.enabled !== "boolean") fail("网关端口或启用状态无效");
    return this.db.tx(async t => {
      const old = await t.get("settings", gatewayKey);
      const token = !old?.tokenHash || body.rotateToken === true ? id() + id() : null;
      const changed = token || old?.host !== host || old?.port !== port || old?.enabled !== body.enabled;
      const record = { ...old, host, port, enabled: body.enabled, tokenHash: token ? hash(token) : old.tokenHash,
        ...(changed ? { ready: false, lastSeen: null, appliedLeases: [] } : {}) };
      await t.put("settings", gatewayKey, record);
      if (changed) for (const lease of await t.list("browserLeases")) await t.del("browserLeases", lease.id);
      await this.service.audit(t, "配置浏览器代理网关", host + ":" + port, actor);
      return { ...this.status(record), ...(token ? { token } : {}) };
    });
  }
  requireBrowser(session) {
    this.service.requireFeishu(session);
    if (!session.deviceId || session.clientType !== "chrome") fail("需要飞书浏览器设备会话", 403);
  }
  async state(t, session, direct = false) {
    this.requireBrowser(session);
    const current = await t.get("sessions", session.id), device = await t.get("devices", session.deviceId);
    if (!current || current.expires <= Date.now()) fail("会话已失效，请重新登录", 401);
    if (!device || device.revokedAt || device.clientType !== "chrome" || device.employeeId !== session.employeeId) fail("浏览器设备已停用", 403);
    let assigned;
    try { assigned = await this.service.assignedNodes(t, session.employeeId, "chrome"); }
    catch (error) {
      if (error.status === 403 && error.message === "没有获授权的已发布节点") fail("暂无获授权的已发布线路，请管理员分配资源后同步", 409);
      throw error;
    }
    const issue = direct ? chromeProxyIssue : clientCompatibility;
    const nodes = assigned.nodes.filter(n => !issue(n.outbound));
    const ids = new Set(nodes.map(n => n.id));
    const pools = assigned.pools.map(p => ({ id: p.id, name: p.name, routes: [...new Set(p.nodes.filter(n => ids.has(n.id)).map(n => n.id))] })).filter(p => p.routes.length);
    return { ...assigned, nodes, pools, excluded: assigned.nodes.filter(n => !ids.has(n.id)).map(n => ({ name: n.name, reason: issue(n.outbound) })) };
  }
  async directPolicy(session) {
    const countries=await this.db.tx(t=>this.state(t,session,true));
    await this.service.countries.refresh(countries.nodes);
    return this.db.tx(async t => {
      const state = await this.state(t, session, true);
      const names = await this.service.clientRouteNames(t, state.nodes);
      const presentation=await this.service.clientRouteMetadata(t,state.nodes);
      let binding = await t.get("browserDirectConnections", session.id);
      const selected = binding && state.nodes.find(node => node.id === binding.routeId);
      if (binding && (!selected || binding.expires <= Date.now())) { await t.del("browserDirectConnections",session.id); binding = null; }
      const fingerprint = selected && binding ? this.directFingerprint(selected) : "";
      return { mode:"direct", authentication:"feishu", deviceId:session.deviceId, revision:state.revision,
        expiresAt:new Date(Math.min(session.expires,Date.now()+120_000)).toISOString(), resourcePools:state.pools,
        routes:state.nodes.map(node => ({...presentation.get(node.id),id:node.id,name:names.get(node.id),displayName:presentation.get(node.id).name,protocol:chromeProxy(node.outbound).scheme})), excludedRoutes:state.excluded,
        connection:{enabled:!!binding,ready:!!binding,routeId:binding?.routeId || "",fingerprint} };
    });
  }
  directFingerprint(node) { return hash(JSON.stringify([node.id,node.outbound])); }
  async directConnect(session, routeId) {
    const result = await this.db.tx(async t => {
      const state = await this.state(t,session,true);
      const node = state.nodes.find(node => node.id === routeId);
      if (!node) fail("该线路未获授权或不支持 Chrome 直连",409);
      const fingerprint = this.directFingerprint(node);
      const expires = Math.min(session.expires,Date.now()+leaseLifetime);
      await t.put("browserDirectConnections",session.id,{id:session.id,deviceId:session.deviceId,routeId,fingerprint,expires});
      return {...chromeProxy(node.outbound),fingerprint,expiresAt:new Date(expires).toISOString()};
    });
    return {...await this.directPolicy(session),proxy:result};
  }
  async directProbes(session, body) {
    const poolId = text(body?.poolId, "资源池", 100);
    return this.db.tx(async t => {
      const state = await this.state(t, session, true);
      const binding = await t.get("browserDirectConnections", session.id);
      const active = binding && state.nodes.find(node => node.id === binding.routeId);
      if (!binding || binding.deviceId !== session.deviceId || binding.expires <= Date.now() || !active || binding.fingerprint !== this.directFingerprint(active))
        fail("请先连接有效线路，再测试资源池", 409);
      const pool = state.pools.find(pool => pool.id === poolId);
      if (!pool) fail("资源池未获授权、尚未发布或没有 Chrome 兼容线路", 409);
      const byId = new Map(state.nodes.map(node => [node.id, node]));
      const expiresAt = new Date(Math.min(session.expires, Date.now() + 120_000)).toISOString();
      // Probe credentials are scoped to an existing grant and publication.
      // Testing never selects a route, creates a lease, or renews the binding.
      return { mode: "direct", authentication: "feishu", deviceId: session.deviceId,
        revision: state.revision, poolId, expiresAt,
        proxies: pool.routes.map(routeId => {
          const node = byId.get(routeId);
          return { routeId, proxy: { ...chromeProxy(node.outbound), fingerprint: this.directFingerprint(node), expiresAt } };
        }) };
    });
  }
  async directDisconnect(session) {
    this.requireBrowser(session);
    await this.db.tx(t => t.del("browserDirectConnections",session.id));
    return {ok:true};
  }
  async policy(session) {
    return this.db.tx(async t => {
      const state = await this.state(t, session), gateway = await t.get("settings", gatewayKey);
      const names = await this.service.clientRouteNames(t, state.nodes);
      const leases = await t.list("browserLeases");
      let lease = leases.find(l => l.sessionId === session.id && l.expires > Date.now());
      if (lease && !state.nodes.some(n => n.id === lease.routeId)) { await t.del("browserLeases", lease.id); lease = null; }
      const status = this.status(gateway);
      const acknowledged = !!lease && gateway?.appliedLeases?.some(l => l.id === lease.id && l.version === lease.version);
      return { authentication: "feishu", deviceId: session.deviceId, revision: state.revision,
        expiresAt: new Date(Date.now() + 120_000).toISOString(), resourcePools: state.pools,
        routes: state.nodes.map(n => ({ id: n.id, name: names.get(n.id), protocol: n.protocol })), excludedRoutes: state.excluded,
        gateway: status, connection: { enabled: !!lease && status.enabled, ready: !!lease && status.ready && acknowledged,
          routeId: lease?.routeId || "", leaseId: lease?.id || "" } };
    });
  }
  async connect(session, routeId) {
    const password = id() + id();
    const lease = await this.db.tx(async t => {
      const state = await this.state(t, session), gateway = await t.get("settings", gatewayKey);
      if (!this.status(gateway).ready) fail("浏览器代理网关尚未就绪，请管理员先部署并配置网关", 503);
      if (!state.nodes.some(n => n.id === routeId)) fail("线路未获授权或已更新", 409);
      for (const old of await t.list("browserLeases")) if (old.sessionId === session.id) await t.del("browserLeases", old.id);
      const lease = { id: id(), version: id(), sessionId: session.id, deviceId: session.deviceId, employeeId: session.employeeId,
        username: "browser-" + id(), passwordHash: hash(password), routeId,
        expires: Math.min(session.expires, Date.now() + leaseLifetime) };
      await t.put("browserLeases", lease.id, lease);
      return { ...lease, host: gateway.host, port: gateway.port };
    });
    return { ...await this.policy(session), proxy: { scheme: "https", host: lease.host, port: lease.port,
      username: lease.username, password, expiresAt: new Date(lease.expires).toISOString() } };
  }
  async select(session, routeId) {
    await this.db.tx(async t => {
      const state = await this.state(t, session);
      if (!state.nodes.some(n => n.id === routeId)) fail("线路未获授权或已更新", 409);
      const lease = (await t.list("browserLeases")).find(l => l.sessionId === session.id && l.expires > Date.now());
      if (!lease) fail("请先连接浏览器代理", 409);
      if (lease.routeId !== routeId) await t.put("browserLeases", lease.id, { ...lease, routeId, version: id() });
    });
    return this.policy(session);
  }
  async renew(session) {
    this.requireBrowser(session);
    const status = await this.service.renewClientSession(session);
    await this.db.tx(async t => {
      const current = await t.get("sessions", session.id);
      if (!current) fail("会话已失效，请重新登录", 401);
      const binding = await t.get("browserDirectConnections",session.id);
      if (binding && binding.expires > Date.now()) await t.put("browserDirectConnections",session.id,{...binding,expires:Math.min(current.expires,Date.now()+leaseLifetime)});
      for (const lease of await t.list("browserLeases")) {
        // A stopped/expired proxy lease is never resurrected by a late heartbeat.
        if (lease.sessionId === session.id && lease.expires > Date.now())
          await t.put("browserLeases", lease.id, { ...lease, expires: Math.min(current.expires, Date.now() + leaseLifetime) });
      }
    });
    return status;
  }
  async disconnect(session, logout = false) {
    this.requireBrowser(session);
    await this.db.tx(async t => {
      await t.del("browserDirectConnections",session.id);
      for (const lease of await t.list("browserLeases")) if (lease.sessionId === session.id) await t.del("browserLeases", lease.id);
      if (logout) await t.del("sessions", session.id);
    });
    return { ok: true };
  }
  async gatewayAuth(req) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const gateway = await this.db.get("settings", gatewayKey);
    if (!token || !gateway?.enabled || !equal(gateway.tokenHash, hash(token))) fail("浏览器网关凭证无效或已停用", 401);
    return gateway;
  }
  async snapshot() {
    const provider = await this.auth.feishuConfig();
    return this.db.tx(async t => {
      const clients = [], nodes = new Map();
      // One bulk read per document kind, rather than repeating database scans for
      // every employee at each five-second gateway poll.
      const records = new Map();
      for (const kind of ["sessions", "devices", "employees", "releases", "pools", "resources"])
        records.set(kind, new Map((await t.list(kind)).map(record => [record.id, record])));
      const cached = { ...t, get: (kind, key) => records.has(kind) ? records.get(kind).get(key) : t.get(kind,key),
        list: kind => records.has(kind) ? [...records.get(kind).values()] : t.list(kind) };
      for (const lease of await t.list("browserLeases")) {
        const session = await cached.get("sessions", lease.sessionId);
        if (!session || session.expires <= Date.now() || lease.expires <= Date.now() || session.authMethod !== "feishu" || session.clientType !== "chrome" || session.providerRevision !== provider.revision) {
          await t.del("browserLeases", lease.id); continue;
        }
        let state;
        try { state = await this.state(cached, session); } catch (e) { if (![401,403,409].includes(e.status)) throw e; await t.del("browserLeases", lease.id); continue; }
        if (!state.nodes.some(n => n.id === lease.routeId)) { await t.del("browserLeases", lease.id); continue; }
        for (const node of state.nodes) nodes.set(node.id, { id: node.id, outbound: clientOutbound(node.outbound) });
        clients.push({ id: lease.id, version: lease.version, username: lease.username, passwordHash: lease.passwordHash,
          selectedNodeId: lease.routeId, allowedNodeIds: state.nodes.map(n => n.id), expiresAt: new Date(Math.min(lease.expires, session.expires)).toISOString() });
      }
      const result = { version: 1, nodes: [...nodes.values()], clients };
      return { ...result, issuedAt: now(), expiresAt: new Date(Date.now() + 30_000).toISOString(), digest: hash(JSON.stringify(result)) };
    });
  }
  async heartbeat(body) {
    if (typeof body.ready !== "boolean" || typeof body.digest !== "string" || !/^[a-f0-9]{64}$/.test(body.digest) || !Array.isArray(body.appliedLeases) || body.appliedLeases.length > 10000 || body.appliedLeases.some(l => typeof l.id !== "string" || typeof l.version !== "string")) fail("网关心跳格式无效");
    await this.db.tx(async t => {
      const record = await t.get("settings", gatewayKey);
      if (!record?.enabled) fail("网关已停用", 401);
      await t.put("settings", gatewayKey, { ...record, ready: body.ready, lastSeen: now(), digest: body.digest,
        partialError: !!body.error,
        appliedLeases: body.appliedLeases.map(l => ({ id: l.id, version: l.version })) });
    });
    return { ok: true };
  }
}

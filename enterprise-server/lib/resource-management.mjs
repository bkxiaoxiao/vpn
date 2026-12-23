import { id, now, text, fail } from "./security.mjs";
import { parseNodes } from "./subscriptions.mjs";
import { parseSubscriptionInfo } from "./subscription-info.mjs";
import { clientCompatibility } from "./client-compatibility.mjs";
import { chromeProxyIssue } from "./chrome-proxy.mjs";
import { jmsNodeService } from "./jms-usage.mjs";
import { reconcileNodes } from "./subscription-identity.mjs";

export function effectiveNodes(data, includeRemoved = false) {
  return data.nodes.filter(n => includeRemoved || !data.removedNodes?.[n.id]).map(n => {
    const patch = data.overrides?.[n.id] || {};
    const outbound = structuredClone(patch.replacement || n.outbound);
    if (patch.name !== undefined) outbound.tag = patch.name;
    if (patch.server !== undefined) outbound.server = patch.server;
    if (patch.port !== undefined) outbound.server_port = patch.port;
    return { ...n, name: outbound.tag, protocol: outbound.type, server: outbound.server,
      port: outbound.server_port, outbound, modified: !!data.overrides?.[n.id],
      removedAt: data.removedNodes?.[n.id] || null };
  });
}
export function resourceView(resource, vault, jmsAccounts = []) {
  const { encrypted, ...r } = resource, data = vault.open(encrypted);
  const nodes = effectiveNodes(data, true);
  const publicNode = ({ id, name, protocol, server, port, outbound, modified, removedAt }) =>
    ({ id, name, protocol, server, port, modified, removedAt, compatibilityIssue: clientCompatibility(outbound),
      jmsServiceId:jmsNodeService({id,name},data),chromeCompatible: !chromeProxyIssue(outbound), chromeIssue: chromeProxyIssue(outbound) });
  const active = nodes.filter(n => !n.removedAt);
  const serviceIds=[...new Set(active.map(n=>jmsNodeService(n,data)).filter(Boolean))];
  const jmsServices=serviceIds.map(serviceId=>({serviceId,nodeCount:active.filter(n=>jmsNodeService(n,data)===serviceId).length,
    account:jmsAccounts.find(a=>a.serviceId===serviceId) || null}));
  return { ...r, version: r.version || 0, sourceType: data.sourceUrl ? "subscription" : "manual",
    nodes: active.length, nodeCount: active.length, nodeDetails: active.map(publicNode),jmsServices,
    removedNodes: nodes.filter(n => n.removedAt).map(publicNode), updated: r.updatedAt || "尚未同步" };
}
const unchanged = (current, old) => {
  if (!current || current.encrypted !== old.encrypted || (current.version || 0) !== (old.version || 0) || current.deletedAt !== old.deletedAt)
    fail("资源已变更，请刷新后重试", 409);
};
export class ResourceManager {
  constructor(db, vault, fetcher, audit, changed = async () => {}) { Object.assign(this, { db, vault, fetcher, audit, changed }); }
  async get(resourceId, body = {}, allowDeleted = false) {
    const r = await this.db.get("resources", resourceId);
    if (!r || (r.deletedAt && !allowDeleted)) fail("资源不存在或已删除", 404);
    if (body.version !== undefined && body.version !== (r.version || 0)) fail("资源已变更，请刷新后重试", 409);
    return r;
  }
  async source(body, oldData = {}) {
    if (body.url && body.content) fail("订阅链接和配置内容只能填写一项");
    if (body.url) {
      const sourceUrl = text(body.url, "订阅链接", 4096), result = await this.fetcher(sourceUrl);
      const content = typeof result === "string" ? result : result.content;
      const parsed = parseNodes(content);
      return { data: { ...oldData, sourceUrl, nodes: parsed.nodes }, warnings: parsed.warnings,
        subscriptionInfo: typeof result === "string" ? parseSubscriptionInfo(null) : result.subscriptionInfo || parseSubscriptionInfo(null) };
    }
    const parsed = parseNodes(text(body.content, "节点或配置", 2 * 1024 * 1024));
    return { data: { ...oldData, sourceUrl: null, nodes: parsed.nodes }, warnings: parsed.warnings, subscriptionInfo: null };
  }
  async add(body, actor) {
    const name = text(body.name, "资源名称", 100), vendor = text(body.vendor, "供应商", 100);
    const parsed = await this.source(body);
    const r = { id: id(), name, vendor, format: body.format ? text(body.format, "资源格式", 30) : "自动识别",
      nodeCount: parsed.data.nodes.length, status: "已解析", createdAt: now(), updatedAt: now(), version: 1,
      subscriptionInfo: parsed.subscriptionInfo, encrypted: this.vault.seal(parsed.data) };
    await this.db.tx(async t => { await t.put("resources", r.id, r); await this.audit(t, "导入资源", name, actor); await this.changed(t,actor); });
    return { id: r.id, nodeCount: r.nodeCount, warnings: parsed.warnings };
  }
  async edit(resourceId, body, actor) {
    const old = await this.get(resourceId, body), data = this.vault.open(old.encrypted);
    const name = text(body.name ?? old.name, "资源名称", 100), vendor = text(body.vendor ?? old.vendor, "供应商", 100);
    const format = text(body.format ?? old.format, "资源格式", 30);
    const parsed = body.url || body.content ? await this.source(body, data) : { data, warnings: [] };
    const next = { ...old, name, vendor, format, version: (old.version || 0) + 1,
      nodeCount: effectiveNodes(parsed.data).length, encrypted: this.vault.seal(parsed.data),
      ...(body.url || body.content ? { updatedAt: now(), status: "已解析", refreshErrorAt: null, infoErrorAt:null, subscriptionInfo: parsed.subscriptionInfo } : {}) };
    await this.db.tx(async t => { unchanged(await t.get("resources", old.id), old); await t.put("resources", old.id, next); await this.audit(t, "修改资源", name, actor); await this.changed(t,actor); });
    return { id: old.id, nodeCount: next.nodeCount, warnings: parsed.warnings };
  }
  async refresh(resourceId, actor) {
    const old = await this.get(resourceId), data = this.vault.open(old.encrypted);
    if (!data.sourceUrl) return { id: old.id, skipped: true };
    let parsed;
    try { parsed = await this.source({ url: data.sourceUrl }, data); }
    catch {
      await this.db.tx(async t => {
        const current = await t.get("resources", old.id);
        if (!current || current.deletedAt || current.encrypted !== old.encrypted || (current.version || 0) !== (old.version || 0)) return;
        await t.put("resources", old.id, { ...current, refreshErrorAt: now(), version: (current.version || 0) + 1 });
        await this.audit(t, "订阅更新失败", old.name, actor);
      });
      fail("订阅更新失败，已保留原配置及上次流量信息", 502);
    }
    parsed.data.nodes = reconcileNodes(data.nodes, parsed.data.nodes);
    const next = { ...old, version: (old.version || 0) + 1, nodeCount: effectiveNodes(parsed.data).length,
      status: "已解析", updatedAt: now(), refreshErrorAt: null, infoErrorAt:null, subscriptionInfo: parsed.subscriptionInfo, encrypted: this.vault.seal(parsed.data) };
    await this.db.tx(async t => { unchanged(await t.get("resources", old.id), old); await t.put("resources", old.id, next); await this.audit(t, "更新订阅", old.name, actor); await this.changed(t,actor); });
    return { id: old.id, nodeCount: next.nodeCount, warnings: parsed.warnings };
  }
  async inspect(resourceId, actor) {
    const old = await this.get(resourceId), data = this.vault.open(old.encrypted);
    if (!data.sourceUrl) fail("手动节点没有可检测的订阅来源", 409);
    let info;
    try {
      const result = await this.fetcher(data.sourceUrl);
      info = typeof result === "string" ? parseSubscriptionInfo(null) : result.subscriptionInfo || parseSubscriptionInfo(null);
    } catch {
      await this.db.tx(async t => {
        const current = await t.get("resources", old.id);
        if (!current || current.deletedAt || current.encrypted !== old.encrypted || (current.version || 0) !== (old.version || 0)) return;
        await t.put("resources", old.id, { ...current, infoErrorAt:now(), version:(current.version || 0)+1 });
        await this.audit(t,"订阅信息检测失败",old.name,actor);
      });
      fail("订阅信息检测失败，已保留上次信息；节点配置未修改",502);
    }
    await this.db.tx(async t => {
      unchanged(await t.get("resources", old.id), old);
      await t.put("resources",old.id,{ ...old, subscriptionInfo:info, infoErrorAt:null, version:(old.version || 0)+1 });
      await this.audit(t,"检测订阅信息",old.name,actor);
    });
    return { id:old.id, subscriptionInfo:info };
  }
  async remove(resourceId, body, actor, restore = false) {
    const old = await this.get(resourceId, body, restore);
    await this.db.tx(async t => {
      unchanged(await t.get("resources", old.id), old);
      await t.put("resources", old.id, { ...old, deletedAt: restore ? null : now(), version: (old.version || 0) + 1 });
      await this.audit(t, restore ? "恢复资源" : "删除资源（回收站）", old.name, actor);
      await this.changed(t,actor);
    });
    return { ok: true };
  }
  async node(resourceId, nodeId, body, actor, action = "edit") {
    const old = await this.get(resourceId, body), data = this.vault.open(old.encrypted);
    const original = data.nodes.find(n => n.id === nodeId);
    if (!original) fail("节点已变更或不存在，请刷新后重试", 404);
    data.overrides ||= {}; data.removedNodes ||= {};
    if (action === "delete") data.removedNodes[nodeId] = now();
    else if (action === "restore") delete data.removedNodes[nodeId];
    else if (action === "reset") delete data.overrides[nodeId];
    else {
      if (data.removedNodes[nodeId]) fail("请先恢复节点", 409);
      const patch = { ...data.overrides[nodeId] };
      if (body.content) {
        const parsed = parseNodes(text(body.content, "节点配置", 16000));
        if (parsed.nodes.length !== 1) fail("节点编辑只接受一条节点配置");
        patch.replacement = parsed.nodes[0].outbound;
      }
      if (body.name !== undefined) patch.name = text(body.name, "节点名称", 150);
      if (body.server !== undefined) {
        patch.server = text(body.server, "服务器", 253);
        if (/[\s/?#@]/.test(patch.server)) fail("服务器应为域名或 IP，不含协议、路径或账号");
      }
      if (body.port !== undefined) {
        if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) fail("节点端口无效");
        patch.port = body.port;
      }
      data.overrides[nodeId] = patch;
      const candidate = effectiveNodes(data).find(n => n.id === nodeId);
      parseNodes(JSON.stringify({ outbounds: [candidate.outbound] }));
    }
    const labels = { edit: "修改节点", delete: "删除节点（回收站）", restore: "恢复节点", reset: "重置节点修改" };
    await this.db.tx(async t => {
      unchanged(await t.get("resources", old.id), old);
      await t.put("resources", old.id, { ...old, nodeCount: effectiveNodes(data).length, version: (old.version || 0) + 1, encrypted: this.vault.seal(data) });
      await this.audit(t, labels[action], old.name + " · " + original.name, actor);
      await this.changed(t,actor);
    });
    return { ok: true };
  }
}

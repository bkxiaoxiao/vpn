import { fail } from "./security.mjs";
import { effectiveNodes } from "./resource-management.mjs";
import { jmsNodeService } from "./jms-usage.mjs";

export function poolAllowsClient(pool, clientType) {
  const scope = pool.clientScope === undefined ? "all" : pool.clientScope;
  return scope === "all" || scope === clientType;
}

// Explicit selection is closed: a subscription refresh never grants newly added nodes.
// Legacy sourceIds retain their existing whole-subscription behavior until edited.
export function poolNodes(pool, resources, vault) {
  const selections = Array.isArray(pool.nodeSelections)
    ? pool.nodeSelections
    : (pool.sourceIds || []).map((resourceId) => ({ resourceId, all: true }));
  const order = new Map((pool.resourceOrder || []).map((id, i) => [id, i]));
  const ordered = [...selections].sort((a, b) => (order.get(a.resourceId) ?? Infinity) - (order.get(b.resourceId) ?? Infinity));
  return ordered.flatMap((selection) => {
    const resource = resources.find((r) => r.id === selection.resourceId && !r.deletedAt);
    if (!resource) return [];
    const data = vault.open(resource.encrypted), nodes = effectiveNodes(data);
    const byId = new Map(nodes.map(node => [node.id, node]));
    // The saved node ID sequence is authoritative; a refresh's source order
    // must not undo the administrator's published ordering.
    return (selection.all ? nodes : selection.nodeIds.map(id => byId.get(id)).filter(Boolean))
      .map((node) => ({ ...node, resourceId: resource.id, jmsServiceId: jmsNodeService(node, data) }));
  });
}

export function validateResourceOrder(input, resources) {
  if (!Array.isArray(input) || input.length > resources.length || new Set(input).size !== input.length)
    fail("订阅分组排序格式无效");
  const available = new Set(resources.filter(r => !r.deletedAt).map(r => r.id));
  if (input.some(id => typeof id !== "string" || !available.has(id))) fail("订阅分组已更新或不存在，请刷新后排序", 409);
  return [...input, ...resources.filter(r => !r.deletedAt && !input.includes(r.id)).map(r => r.id)];
}

export function validateSelections(input, resources, vault) {
  if (!Array.isArray(input) || input.length > resources.length)
    fail("节点选择格式无效");
  const seen = new Set();
  return input.map((selection) => {
    const resource = resources.find((r) => r.id === selection?.resourceId && !r.deletedAt);
    if (!resource || seen.has(resource.id)) fail("资源不存在或重复");
    seen.add(resource.id);
    if (!Array.isArray(selection.nodeIds) || !selection.nodeIds.length)
      fail("请为所选来源选择节点");
    const nodeIds = [...new Set(selection.nodeIds)];
    const available = new Set(effectiveNodes(vault.open(resource.encrypted)).map((n) => n.id));
    if (nodeIds.some((nodeId) => !available.has(nodeId)))
      fail("所选节点已更新或不存在，请刷新后重新选择", 409);
    return { resourceId: resource.id, nodeIds };
  });
}

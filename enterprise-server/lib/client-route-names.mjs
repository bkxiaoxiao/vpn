import { effectiveNodes } from "./resource-management.mjs";
import { jmsNodeService, jmsServiceId } from "./jms-usage.mjs";

// This is a provider quota indicator, never a reachability check or an access grant.
export function hasAvailableQuota(info, failed = false, time = Date.now()) {
  if (failed || info?.available !== true) return false;
  if (info.expiresAt && (!Number.isFinite(Date.parse(info.expiresAt)) || Date.parse(info.expiresAt) <= time)) return false;
  if (info.unlimited === true) return true;
  return Number.isSafeInteger(info.remainingBytes) && info.remainingBytes > 0;
}

const sameOutbound = (a, b) => a && b && JSON.stringify(a.outbound) === JSON.stringify(b.outbound);

export async function clientRouteNames(t, vault, nodes, {metadata=false,countries=new Map()}={}) {
  const sources = new Set(nodes.map(n => n.resourceId));
  const resources = new Map((await t.list("resources")).filter(r => sources.has(r.id)).map(r => [r.id, r]));
  const accounts = new Map((await t.list("jmsAccounts")).map(a => [a.serviceId, a]));
  const decoded = new Map();
  const names = new Map();
  for (const node of nodes) {
    const resource = resources.get(node.resourceId);
    let serviceId = node.jmsServiceId, unresolved = false;
    // New snapshots capture the account identity. Old snapshots are resolved
    // conservatively; unpublished replacement credentials must not supply a label.
    if (serviceId === undefined && resource) {
      if (!decoded.has(resource.id)) {
        const data = vault.open(resource.encrypted);
        decoded.set(resource.id, { data, nodes: new Map(effectiveNodes(data, true).map(n => [n.id, n])) });
      }
      const current = decoded.get(resource.id);
      if (sameOutbound(node, current.nodes.get(node.id))) serviceId = jmsNodeService(node, current.data);
      else {
        serviceId = jmsServiceId(node.outbound?.tag) || jmsServiceId(node.name);
        if (!serviceId) {
          const original = current.data.nodes.find(n => n.id === node.id);
          if (sameOutbound(node, original)) serviceId = jmsServiceId(original.name);
          else unresolved = true;
        }
      }
    }
    const account = serviceId && accounts.get(serviceId);
    // A JMS account is authoritative. Never inherit another JMS account's
    // balance, or the parent subscription's balance, when its query is missing.
    const info = serviceId ? account?.info : resource?.subscriptionInfo;
    const failed = unresolved || !resource || resource.deletedAt || (serviceId
      ? !account || account.lastErrorAt
      : resource.infoErrorAt || resource.refreshErrorAt);
    const prefix = hasAvailableQuota(info, failed) ? "🟢" : "🔴";
    const name=String(node.name).replace(/^(?:(?:🔴|🟢)\s*)+/u, "");
    names.set(node.id,metadata?{id:node.id,name:name.replace(/^(?:[\u{1F1E6}-\u{1F1FF}]{2}\s*)+/u,""),countryCode:countries.get(node.id)||null,quotaAvailable:prefix==="🟢"}:`${prefix} ${name}`);
  }
  return names;
}

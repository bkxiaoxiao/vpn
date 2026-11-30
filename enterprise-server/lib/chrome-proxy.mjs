import net from "node:net";

const hostName = value => String(value || "").replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
export function chromeProxyIssue(outbound) {
  const o = outbound || {};
  if (!["http", "socks"].includes(o.type)) return "Chrome 不支持直接连接此协议";
  if (typeof o.server !== "string" || !o.server || /[\s/@?#\\\x00-\x1f]/.test(o.server) || !Number.isInteger(o.server_port) || o.server_port < 1 || o.server_port > 65535) return "代理地址或端口无效";
  const host = hostName(o.server);
  if ((!net.isIP(host) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) || host.includes("..")) return "代理域名无效";
  if (o.detour || o.transport || o.path || o.headers || (o.network && o.network !== "tcp")) return "节点依赖 Chrome 无法设置的传输或分流参数";
  for (const key of ["username", "password"]) if (o[key] !== undefined && (typeof o[key] !== "string" || /[\r\n\0]/.test(o[key]))) return "代理认证参数无效";
  if (o.username?.includes(":")) return "Chrome 无法安全编码包含冒号的代理用户名";
  const tls = o.tls;
  if (tls !== undefined && (!tls || typeof tls !== "object" || Array.isArray(tls) || (tls.enabled !== undefined && typeof tls.enabled !== "boolean"))) return "TLS 配置格式无效";
  if (o.type === "socks") {
    if (o.username || o.password) return "Chrome 不支持 SOCKS 用户名密码认证";
    if (tls?.enabled) return "Chrome 不支持 SOCKS+TLS";
    if (![undefined, "4", "5", 4, 5].includes(o.version)) return "Chrome 仅支持 SOCKS4 和 SOCKS5，不支持 SOCKS4a";
    return null;
  }
  if (o.version !== undefined) return "Chrome 无法设置此 HTTP 代理版本参数";
  if (!tls?.enabled) return null;
  if (tls.insecure || tls.disable_sni) return "Chrome HTTPS 代理必须校验证书并使用正常 SNI";
  if (tls.server_name && hostName(tls.server_name) !== host) return "Chrome 无法为 HTTPS 代理设置自定义 SNI";
  if (Object.keys(tls).some(key => !["enabled", "server_name", "insecure", "disable_sni"].includes(key))) return "节点包含 Chrome 无法设置的自定义 TLS 参数";
  return null;
}
export function chromeProxy(outbound) {
  const issue = chromeProxyIssue(outbound);
  if (issue) throw new Error(issue);
  const proxy = { scheme: outbound.type === "http" ? outbound.tls?.enabled ? "https" : "http" : String(outbound.version || "5") === "4" ? "socks4" : "socks5",
    host: hostName(outbound.server), port: outbound.server_port };
  if (outbound.type === "http" && (outbound.username || outbound.password)) {
    proxy.username = outbound.username || ""; proxy.password = outbound.password || "";
  }
  return proxy;
}

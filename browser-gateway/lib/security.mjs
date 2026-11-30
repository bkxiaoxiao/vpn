import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

export function failure(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
export const hash = value => crypto.createHash("sha256").update(value).digest("hex");
export function equalHash(a, b) {
  return typeof a === "string" && typeof b === "string" && /^[a-f0-9]{64}$/.test(a) &&
    /^[a-f0-9]{64}$/.test(b) && crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
export function publicIP(address) {
  const ip = address.toLowerCase().split("%")[0];
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 88)) || (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51) || (a === 203 && b === 0));
  }
  if (!net.isIPv6(ip) || !/^[23]/.test(ip) || ip.startsWith("2001:db8") || ip.startsWith("2002:") ||
    ip.startsWith("3ffe:") || ip.startsWith("3fff:")) return false;
  const parts = ip.split(":");
  if (parts[0] === "2001" && parseInt(parts[1] || "0", 16) < 0x200) return false;
  return true;
}
export function targetAuthority(host, port) {
  return (net.isIPv6(host) ? `[${host}]` : host) + ":" + port;
}
export function parseConnect(input) {
  if (typeof input !== "string" || input.length > 4096 || /[\s/@?#\\]/.test(input)) throw failure("Invalid proxy target");
  let url;
  try { url = new URL("http://" + input); } catch { throw failure("Invalid proxy target"); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // URL normalizes :80 away. Parse the explicit authority suffix instead.
  const match = /:(\d+)$/.exec(input);
  const port = match ? Number(match[1]) : 0;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || url.pathname !== "/") throw failure("Invalid proxy target");
  return { host, port };
}
export async function resolveTarget(host, lookup = dns.lookup) {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost" || /\.(localhost|local|internal|lan|home|test|invalid)$/.test(normalized) ||
    normalized === "metadata.google.internal") throw failure("Private proxy target refused", 403);
  const addresses = net.isIP(normalized) ? [{ address: normalized }] : await lookup(normalized, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !publicIP(item.address))) throw failure("Private proxy target refused", 403);
  // The front door passes this literal IP to sing-box. An upstream DNS lookup
  // cannot rebind an accepted hostname to VM metadata or a private network.
  return (addresses.find(item => net.isIPv4(item.address)) || addresses[0]).address;
}
export function proxyCredentials(header) {
  if (typeof header !== "string" || header.length > 2048 || !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(header)) return null;
  const data = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colon = data.indexOf(":");
  if (colon < 1 || data.length > 1024 || /[\r\n\0]/.test(data)) return null;
  return { username: data.slice(0, colon), passwordHash: hash(data.slice(colon + 1)) };
}

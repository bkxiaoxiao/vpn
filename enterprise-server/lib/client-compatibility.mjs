// sing-box 1.13 SOCKS outbounds do not implement TLS. Never strip enabled
// TLS or convert SOCKS to HTTP: that would change the upstream protocol/security.
export function clientCompatibility(outbound) {
  return outbound.type === "socks" && outbound.tls?.enabled
    ? "当前客户端核心不支持 SOCKS+TLS，请供应商提供其他协议"
    : null;
}
export function clientOutbound(outbound) {
  if (clientCompatibility(outbound)) throw new Error("Unsupported SOCKS+TLS");
  const copy = structuredClone(outbound);
  if (copy.type === "socks") delete copy.tls; // Explicitly disabled TLS is a no-op.
  return copy;
}

import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { SnapshotState } from "./lib/snapshot.mjs";
import { CoreManager } from "./lib/core.mjs";
import { createProxyServer } from "./lib/proxy.mjs";
import { ControlPoller } from "./lib/control.mjs";

export function loadConfig(env = process.env) {
  let base;
  try { base = new URL(env.CONTROL_URL); } catch { throw Error("CONTROL_URL must be a public HTTPS origin"); }
  if (base.protocol !== "https:" || base.username || base.password || !["", "/"].includes(base.pathname) || base.search || base.hash)
    throw Error("CONTROL_URL must be an HTTPS origin");
  if (typeof env.GATEWAY_TOKEN !== "string" || env.GATEWAY_TOKEN.length < 32) throw Error("GATEWAY_TOKEN must have at least 32 characters");
  if (!env.TLS_CERT_FILE || !env.TLS_KEY_FILE) throw Error("TLS_CERT_FILE and TLS_KEY_FILE are required");
  const port = Number(env.LISTEN_PORT || 443), healthPort = Number(env.HEALTH_PORT || 8081);
  if (![port, healthPort].every(value => Number.isInteger(value) && value > 0 && value < 65536) || port === healthPort) throw Error("Invalid listen ports");
  return { base: base.origin, token: env.GATEWAY_TOKEN, port, healthPort, binary: env.SING_BOX_PATH || "sing-box",
    directory: env.CORE_TEMP_DIR || "/tmp", tls: { cert: fs.readFileSync(env.TLS_CERT_FILE), key: fs.readFileSync(env.TLS_KEY_FILE) } };
}
export async function startGateway(config = loadConfig()) {
  const state = new SnapshotState(); const core = new CoreManager(config);
  const proxy = createProxyServer({ tls: config.tls, state, core });
  const poller = new ControlPoller({ ...config, state, core });
  const health = http.createServer((req, res) => {
    state.sweep(); const ready = Boolean(state.current && (!state.current.nodes.size || core.current?.running));
    res.writeHead(req.url === "/health" ? ready ? 200 : 503 : 404, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: req.url === "/health" && ready }));
  });
  await new Promise(resolve => health.listen(config.healthPort, "127.0.0.1", resolve));
  await new Promise(resolve => proxy.server.listen(config.port, "0.0.0.0", resolve));
  poller.start(); console.log("Relay browser proxy started; waiting for control authorization");
  let stopping;
  const close = () => stopping ||= (async () => { state.current = null; state.emit("revokeAll"); await poller.stop(); await proxy.close(); await new Promise(resolve => health.close(resolve)); await core.stop(); })();
  return { ...proxy, state, core, poller, health, close };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const gateway = await startGateway();
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void gateway.close().then(() => process.exit(0)));
}

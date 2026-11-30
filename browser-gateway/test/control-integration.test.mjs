import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createControlServer } from "../../enterprise-server/server.mjs";
import { CoreManager } from "../lib/core.mjs";
import { SnapshotState } from "../lib/snapshot.mjs";
import { createProxyServer } from "../lib/proxy.mjs";
import { ControlPoller } from "../lib/control.mjs";

const binary = process.env.SING_BOX_PATH || ["/opt/homebrew/bin/sing-box", "/usr/local/bin/sing-box"].find(existsSync);
const listen = async server => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return server.address().port; };
const close = async server => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); };
test("actual enterprise control server snapshot/heartbeat connects an isolated browser lease without metering, then revokes it", { skip: !binary }, async t => {
  const config = { local: true, dataKey: "e7".repeat(32), dbFile: ":memory:", base: "http://127.0.0.1", feishuId: "test-app", feishuSecret: "test-only-secret", tenant: "test-tenant", adminIds: [] };
  const app = await createControlServer(config); config.base += ":" + await listen(app.server);
  t.after(async () => { await close(app.server); await app.db.close(); });
  const upstreamSockets = new Set();
  const origin = http.createServer((_req, res) => res.end("isolated-purchased-node"));
  origin.on("connect", (_req, socket) => {
    upstreamSockets.add(socket); socket.once("close", () => upstreamSockets.delete(socket)); socket.on("error", () => {});
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let request = "";
    socket.on("data", chunk => {
      request += chunk.toString();
      if (!request.includes("\r\n\r\n")) return;
      const body = "isolated-purchased-node";
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  const originPort = await listen(origin); t.after(async () => { for (const socket of upstreamSockets) socket.destroy(); await close(origin); });
  const resource = await app.service.addResource({ name: "test-resource", vendor: "test-vendor", content: JSON.stringify({ outbounds: [{ type: "http", tag: "test-node", server: "127.0.0.1", server_port: originPort }] }) }, "test");
  const pool = await app.service.pool({ name: "test-pool", sourceIds: [resource.id] }, null, "test");
  const employee = await app.service.employee({ name: "test-employee", openId: "ou_test_employee", dept: "test", enabled: true, poolIds: [pool.id] }, null, "test");
  await app.service.publish({ note: "isolated browser fixture" }, "test");
  const gateway = await app.browser.save({ host: "proxy.example.com", port: 443, enabled: true }, "test");
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "relay-browser-control-test-")); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const core = new CoreManager({ binary, directory: folder, pinNode: async node => structuredClone(node) }); t.after(() => core.stop());
  const state = new SnapshotState();
  const poller = new ControlPoller({ base: config.base, token: gateway.token, state, core });
  await poller.tick(); assert.equal((await app.browser.publicStatus()).ready, true); assert.equal(state.current.nodes.size, 0);
  const proof = { authMethod: "feishu", clientType: "chrome", feishuAt: Date.now(), providerRevision: (await app.auth.feishuConfig()).revision, installationId: randomUUID() };
  // This test creates a fixture proof inside an isolated in-memory service. The
  // shipping browser flow obtains it only through Feishu + PKCE, covered by the
  // control service's authentication tests; there is no test login endpoint.
  const device = await app.service.createDevice(employee.id, { name: "isolated-chrome", platform: "Chrome" }, "test", proof);
  async function request(endpoint, body) {
    const response = await fetch(config.base + "/api/browser/" + endpoint, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + device.token, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 200); return response.json();
  }
  const policy = await request("policy"); assert.equal(policy.routes.length, 1); assert.ok(!JSON.stringify(policy).includes("server_port"));
  const connected = await request("connect", { routeId: policy.routes[0].id }); assert.equal(connected.connection.ready, false); assert.ok(connected.proxy.password);
  await poller.tick(); const ready = await request("policy"); assert.equal(ready.connection.ready, true);
  const id = core.current.id;
  const proxy = createProxyServer({ state, core, resolve: async () => "8.8.8.8" }); const proxyPort = await listen(proxy.server); t.after(() => proxy.close());
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, path: "http://public.example.com/check", headers: { "proxy-authorization": "Basic " + Buffer.from(connected.proxy.username + ":" + connected.proxy.password).toString("base64") }, agent: false }, res => {
      let body = ""; res.on("data", chunk => body += chunk); res.on("end", () => resolve({ status: res.statusCode, body }));
    }); req.on("error", reject); req.end();
  });
  assert.deepEqual(response, { status: 200, body: "isolated-purchased-node" });
  poller.fetcher = (url, options) => url.endsWith("heartbeat") ? Promise.reject(Error("test-only lost heartbeat")) : fetch(url, options);
  await poller.tick(); assert.ok(state.current); assert.equal(core.current.id, id); assert.equal(state.leases().length, 1);
  assert.equal(poller.lastError, "Gateway acknowledgement temporarily unavailable");
  poller.fetcher = fetch;
  await request("disconnect", {}); await poller.tick(); assert.deepEqual(state.leases(), []);
  assert.equal(Number((await app.db.q("SELECT count(*) AS n FROM usage_events"))[0].n), 0);
});

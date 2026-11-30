import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { SnapshotState, validateSnapshot } from "../lib/snapshot.mjs";
import { hash, publicIP, parseConnect, proxyCredentials, resolveTarget } from "../lib/security.mjs";
import { CoreManager, coreConfig } from "../lib/core.mjs";
import { createProxyServer } from "../lib/proxy.mjs";
import { ControlPoller } from "../lib/control.mjs";

const baseTime = Date.now();
function snapshot({ now = baseTime, clients, nodes } = {}) {
  return { version: 1, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30000).toISOString(), digest: "test-digest",
    nodes: nodes ?? [{ id: "a", outbound: { type: "http", server: "edge.example.com", server_port: 80 } }, { id: "b", outbound: { type: "http", server: "edge2.example.com", server_port: 80 } }],
    clients: clients ?? [client("alice", "a", now), client("bob", "b", now)] };
}
function client(id, selectedNodeId = "a", now = baseTime) {
  return { id, username: id, passwordHash: hash("test-only-" + id), selectedNodeId, allowedNodeIds: ["a", "b"], expiresAt: new Date(now + 3600000).toISOString(), version: id + "-version" };
}
const credentials = id => "Basic " + Buffer.from(id + ":test-only-" + id).toString("base64");
const listen = async server => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return server.address().port; };
const close = async server => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); };

test("snapshot validation rejects unknown permissions, duplicate identity, expired and overlong snapshots", () => {
  const raw = snapshot(); const value = validateSnapshot(raw, baseTime);
  assert.equal(value.nodes.size, 2); assert.equal(value.clients.size, 2);
  for (const invalid of [
    { ...raw, version: 2 }, { ...raw, expiresAt: new Date(baseTime).toISOString() },
    { ...raw, expiresAt: new Date(baseTime + 120000).toISOString() },
    { ...raw, clients: [{ ...raw.clients[0], selectedNodeId: "not-authorized" }] },
    { ...raw, clients: [{ ...raw.clients[0], allowedNodeIds: ["b"] }] },
    { ...raw, clients: [raw.clients[0], raw.clients[0]] },
    { ...raw, clients: [{ ...raw.clients[0], passwordHash: "plaintext" }] },
  ]) assert.throws(() => validateSnapshot(invalid, baseTime));
});

test("one employee selecting or revoking affects only that employee; stale snapshot fails closed", () => {
  let now = baseTime; const state = new SnapshotState({ now: () => now });
  state.apply(validateSnapshot(snapshot(), now));
  const changes = []; let all = 0; state.on("revoke", id => changes.push(id)); state.on("revokeAll", () => all++);
  const alice = state.authorize(credentials("alice")); assert.equal(alice.selectedNodeId, "a");
  const bob = state.authorize(credentials("bob"));
  assert.throws(() => state.authorize(credentials("admin-token")), e => e.status === 407);
  const next = snapshot(); next.clients[0] = { ...next.clients[0], selectedNodeId: "b", version: "selection-2" };
  state.apply(validateSnapshot(next, now));
  assert.deepEqual(changes, ["alice"]); assert.throws(() => state.confirm(alice)); state.confirm(bob);
  state.apply(validateSnapshot(snapshot({ clients: [next.clients[1]] }), now));
  assert.deepEqual(changes, ["alice", "alice"]); state.confirm(bob);
  now += 30001; state.sweep(); assert.equal(all, 1);
  assert.throws(() => state.authorize(credentials("bob")), e => e.status === 503);
  assert.deepEqual(state.leases(), []);
});

test("proxy Basic parser, private/metadata/DNS rebinding rejection and public destination pinning", async () => {
  assert.deepEqual(proxyCredentials(credentials("alice")), { username: "alice", passwordHash: hash("test-only-alice") });
  assert.equal(proxyCredentials("Bearer administrator-token"), null);
  assert.equal(proxyCredentials("Basic " + Buffer.from("alice:bad\r\nvalue").toString("base64")), null);
  assert.deepEqual(parseConnect("[2606:4700::1111]:443"), { host: "2606:4700::1111", port: 443 });
  assert.deepEqual(parseConnect("example.com:80"), { host: "example.com", port: 80 });
  for (const authority of ["example.com", "user@host:443", "host:443/path", "host:0", "host:99999", "host:443\r\n"]) assert.throws(() => parseConnect(authority));
  for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.1.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1", "2001::1", "2001:2::1", "2002:a00:1::", "3fff::1"]) assert.equal(publicIP(ip), false, ip);
  for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700::1111", "2001:4860:4860::8888"]) assert.equal(publicIP(ip), true, ip);
  await assert.rejects(resolveTarget("metadata.google.internal"));
  await assert.rejects(resolveTarget("edge.example.com", async () => [{ address: "8.8.8.8" }, { address: "10.0.0.1" }]));
  assert.equal(await resolveTarget("edge.example.com", async () => [{ address: "8.8.8.8" }]), "8.8.8.8");
});

test("front door strips proxy credentials, pins destinations, rechecks authorization and challenges invalid credentials", async t => {
  const observed = [];
  const upstream = http.createServer((req, res) => { observed.push({ url: req.url, headers: req.headers }); res.end("upstream-ok"); });
  const upstreamPort = await listen(upstream); t.after(() => close(upstream));
  const state = new SnapshotState(); state.apply(validateSnapshot(snapshot({ now: Date.now() })));
  let acquired = [];
  const gateway = createProxyServer({ state, core: { acquire(id) { acquired.push(id); return upstreamPort; } }, resolve: async host => { assert.equal(host, "public.example.com"); return "8.8.8.8"; } });
  const port = await listen(gateway.server); t.after(() => gateway.close());
  function request(auth, target = "http://public.example.com/test") {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: target, headers: { "proxy-authorization": auth || "", "proxy-connection": "keep-alive", "x-safe": "safe" }, agent: false }, res => {
        let body = ""; res.on("data", chunk => body += chunk); res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
      }); req.on("error", reject); req.end();
    });
  }
  assert.equal((await request(credentials("alice"))).body, "upstream-ok");
  assert.equal((await request(credentials("bob"))).status, 200);
  assert.deepEqual(acquired, ["a", "b"]);
  assert.equal(observed[0].url, "http://8.8.8.8/test"); assert.equal(observed[0].headers.host, "public.example.com:80");
  assert.equal(observed[0].headers["proxy-authorization"], undefined); assert.equal(observed[0].headers["proxy-connection"], undefined);
  assert.equal(observed[0].headers["x-safe"], "safe");
  const rejected = await request("Basic " + Buffer.from("alice:incorrect").toString("base64"));
  assert.equal(rejected.status, 407); assert.match(rejected.headers["proxy-authenticate"], /^Basic/);
  assert.equal((await request(credentials("alice"), "https://public.example.com/test")).status, 400);
});

test("authorization revoked during asynchronous DNS cannot reach an upstream", async t => {
  const state = new SnapshotState(); const raw = snapshot({ now: Date.now() }); state.apply(validateSnapshot(raw));
  let acquired = false, completeDNS;
  const dns = new Promise(resolve => { completeDNS = resolve; });
  const gateway = createProxyServer({ state, core: { acquire() { acquired = true; throw Error("Must not reach core"); } }, resolve: () => dns });
  const port = await listen(gateway.server); t.after(() => gateway.close());
  const response = new Promise(resolve => {
    const req = http.request({ host: "127.0.0.1", port, path: "http://public.example.com/", headers: { "proxy-authorization": credentials("alice") }, agent: false }, res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", () => resolve(0)); req.end();
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  state.apply(validateSnapshot({ ...raw, clients: [raw.clients[1]] })); completeDNS("8.8.8.8");
  assert.ok([0, 407].includes(await response)); assert.equal(acquired, false);
});

test("live proxy tunnels close when the control snapshot expires, without a new browser request", async t => {
  let now = baseTime;
  const state = new SnapshotState({ now: () => now }); state.apply(validateSnapshot(snapshot(), now));
  const sockets = new Set();
  const upstream = http.createServer();
  upstream.on("connect", (_req, socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); });
  const upstreamPort = await listen(upstream); t.after(async () => { for (const socket of sockets) socket.destroy(); await close(upstream); });
  const gateway = createProxyServer({ state, core: { acquire() { return upstreamPort; } }, resolve: async () => "8.8.8.8" });
  const port = await listen(gateway.server); t.after(() => gateway.close());
  const socket = net.connect({ host: "127.0.0.1", port }); await once(socket, "connect");
  socket.write(`CONNECT public.example.com:443 HTTP/1.1\r\nHost: public.example.com\r\nProxy-Authorization: ${credentials("alice")}\r\n\r\n`);
  const [accepted] = await once(socket, "data"); assert.match(accepted.toString(), /^HTTP\/1.1 200/);
  const ended = once(socket, "close"); now += 30001; state.sweep(); await ended;
  assert.equal(socket.destroyed, true);
});

test("control poller applies independent lease snapshots without recreating unchanged node core and acknowledges exact versions", async () => {
  let now = baseTime, body = snapshot(); const requests = [], calls = [];
  const state = new SnapshotState({ now: () => now });
  const core = { current: { running: true }, async prepare(nodes) { calls.push([...nodes.keys()]); return { run: {}, changed: false }; }, commit() {} };
  const fetcher = async (url, options) => { requests.push({ url, options }); return new Response(url.endsWith("snapshot") ? JSON.stringify(body) : "{}", { status: 200 }); };
  const poller = new ControlPoller({ base: "https://control.example.com", token: "test-only-gateway-token", state, core, fetcher, now: () => now });
  await poller.tick();
  const heartbeat = JSON.parse(requests[1].options.body);
  assert.equal(heartbeat.ready, true); assert.deepEqual(heartbeat.appliedLeases, [{ id: "alice", version: "alice-version" }, { id: "bob", version: "bob-version" }]);
  assert.equal(requests[0].options.redirect, "error"); assert.equal(requests[0].options.headers.authorization, "Bearer test-only-gateway-token");
  body = { ...body, clients: [{ ...body.clients[0], selectedNodeId: "b", version: "changed" }, body.clients[1]] };
  await poller.tick(); assert.equal(state.authorize(credentials("alice")).selectedNodeId, "b"); assert.equal(calls.length, 2);
  poller.fetcher = async () => { throw Error("private upstream credentials must not leak"); };
  await poller.tick(); assert.equal(state.authorize(credentials("alice")).selectedNodeId, "b");
  assert.ok(!poller.lastError.includes("private upstream"));
  now += 30001; await poller.tick(); assert.equal(state.current, null);
});

const binary = process.env.SING_BOX_PATH || ["/opt/homebrew/bin/sing-box", "/usr/local/bin/sing-box"].find(existsSync);
test("actual sing-box + TLS proxy isolates users, preserves other tunnels, stages node changes and cleans secrets", { skip: !binary }, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "relay-browser-tests-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", path.join(folder, "key.pem"), "-out", path.join(folder, "cert.pem")], { stdio: "ignore" });
  const cert = await fs.readFile(path.join(folder, "cert.pem")), key = await fs.readFile(path.join(folder, "key.pem"));
  const incoming = [], tunnels = new Set();
  function origin(label) {
    const server = http.createServer((req, res) => res.end(label));
    server.on("connect", (req, socket) => {
      incoming.push({ label, auth: req.headers["proxy-authorization"], target: req.url }); tunnels.add(socket); socket.on("error", () => {}); socket.on("close", () => tunnels.delete(socket));
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n" + label + "\n");
      socket.on("data", chunk => socket.write(label + ":" + chunk));
    }); return server;
  }
  const a = origin("A"), b = origin("B"); const portA = await listen(a), portB = await listen(b);
  t.after(async () => { for (const socket of tunnels) socket.destroy(); await Promise.all([close(a), close(b)]); });
  const nodes = [{ id: "a", outbound: { type: "http", server: "127.0.0.1", server_port: portA } }, { id: "b", outbound: { type: "http", server: "127.0.0.1", server_port: portB } }];
  const state = new SnapshotState(); const first = validateSnapshot(snapshot({ now: Date.now(), nodes }));
  const core = new CoreManager({ binary, directory: folder, drainMilliseconds: 1000, pinNode: async node => structuredClone(node) }); t.after(() => core.stop());
  const candidate = await core.prepare(first.nodes); core.commit(candidate); state.apply(first);
  const runId = core.current.id;
  const permission = await fs.stat(path.join(core.current.directory, "config.json")); assert.equal(permission.mode & 0o777, 0o600);
  const config = coreConfig(nodes, new Map([["a", 12340], ["b", 12341]]));
  assert.ok(config.inbounds.every(n => n.listen === "127.0.0.1")); assert.equal(config.experimental, undefined); assert.deepEqual(config.route.rules.at(-1), { action: "reject" });
  const gateway = createProxyServer({ tls: { cert, key }, state, core, resolve: async () => "8.8.8.8" });
  const gatewayPort = await listen(gateway.server); t.after(() => gateway.close());
  async function tunnel(id) {
    const socket = tls.connect({ host: "127.0.0.1", port: gatewayPort, servername: "localhost", ca: cert }); socket.on("error", () => {}); await once(socket, "secureConnect");
    socket.write(`CONNECT public.example.com:443 HTTP/1.1\r\nHost: public.example.com:443\r\nProxy-Authorization: ${credentials(id)}\r\n\r\n`);
    let data = "";
    while (!/\r\n\r\n[AB]\n/.test(data)) { const [chunk] = await once(socket, "data"); data += chunk.toString(); }
    return { socket, label: data.slice(-2, -1), initial: data };
  }
  const alice = await tunnel("alice"), bob = await tunnel("bob"); assert.equal(alice.label, "A"); assert.equal(bob.label, "B");
  assert.ok(incoming.every(item => item.auth === undefined && item.target === "8.8.8.8:443"));
  const aliceClosed = once(alice.socket, "close");
  const selected = snapshot({ now: Date.now(), nodes }); selected.clients[0] = { ...selected.clients[0], selectedNodeId: "b", version: "new-selection" };
  const next = validateSnapshot(selected); const same = await core.prepare(next.nodes); assert.equal(same.changed, false); core.commit(same); state.apply(next);
  await aliceClosed; assert.equal(bob.socket.destroyed, false); assert.equal(core.current.id, runId);
  bob.socket.write("still-live"); const [echo] = await once(bob.socket, "data"); assert.equal(echo.toString(), "B:still-live");
  const aliceNew = await tunnel("alice"); assert.equal(aliceNew.label, "B");
  const bobClosed = once(bob.socket, "close"); state.apply(validateSnapshot({ ...selected, clients: [selected.clients[0]] })); await bobClosed; assert.equal(aliceNew.socket.destroyed, false);
  // A published node revision is staged and swapped, while authorized old
  // tunnels continue on the previous core until the bounded drain deadline.
  const changedNodes = [{ ...nodes[0], outbound: { ...nodes[0].outbound, server_port: portB } }, nodes[1]];
  const replacement = await core.prepare(new Map(changedNodes.map(n => [n.id, n]))); assert.equal(replacement.changed, true); core.commit(replacement);
  assert.notEqual(core.current.id, runId); assert.equal(aliceNew.socket.destroyed, false);
  aliceNew.socket.destroy(); await core.stop(); assert.equal(core.runs.size, 0);
  assert.deepEqual((await fs.readdir(folder)).filter(name => name.startsWith("relay-browser-core-")), []);
});

test("an invalid published outbound is isolated while valid core ports and other leases remain ready", { skip: !binary }, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "relay-browser-invalid-node-")); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const manager = new CoreManager({ binary, directory: folder, pinNode: async node => structuredClone(node) }); t.after(() => manager.stop());
  const good = { id: "a", outbound: { type: "http", server: "127.0.0.1", server_port: 12345 } };
  const bad = { id: "b", outbound: { type: "socks", server: "127.0.0.1", server_port: 12346, tls: { enabled: true } } };
  const raw = snapshot({ now: Date.now(), nodes: [good, bad] });
  const requests = [];
  const state = new SnapshotState();
  const poller = new ControlPoller({ base: "https://control.example.com", token: "test-only", state, core: manager,
    fetcher: async (url, options) => { requests.push({ url, options }); return new Response(url.endsWith("snapshot") ? JSON.stringify(raw) : "{}"); } });
  await poller.tick();
  assert.ok(manager.current.running); assert.equal(manager.current.ports.has("a"), true); assert.equal(manager.current.ports.has("b"), false);
  assert.deepEqual([...manager.excludedNodeIds], ["b"]);
  const heartbeat = JSON.parse(requests.find(r => r.url.endsWith("heartbeat")).options.body);
  assert.equal(heartbeat.ready, true); assert.deepEqual(heartbeat.appliedLeases, [{ id: "alice", version: "alice-version" }]);
  assert.equal(heartbeat.error, "Some published nodes failed core validation");
  const before = manager.current.id; await poller.tick(); assert.equal(manager.current.id, before);
  raw.nodes[0].outbound = { ...bad.outbound };
  requests.length = 0; await poller.tick();
  const unavailable = JSON.parse(requests.find(r => r.url.endsWith("heartbeat")).options.body);
  assert.equal(manager.current, null); assert.equal(unavailable.ready, false); assert.deepEqual(unavailable.appliedLeases, []);
});

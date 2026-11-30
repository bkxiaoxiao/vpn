import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { failure, hash, resolveTarget, targetAuthority } from "./security.mjs";

const protocols = new Set(["http", "socks", "shadowsocks", "vmess", "vless", "trojan", "hysteria2", "tuic"]);
export async function pinUpstream(node, resolve = resolveTarget) {
  const copy = structuredClone(node), outbound = copy.outbound;
  if (!outbound || typeof outbound.server !== "string") throw failure("Invalid upstream endpoint");
  const original = outbound.server.replace(/^\[|\]$/g, "");
  let timer;
  try {
    outbound.server = await Promise.race([resolve(original), new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure("Upstream DNS timed out")), 3000);
    })]);
  } finally { clearTimeout(timer); }
  // Pin the dial IP while retaining the provider hostname for TLS and virtual
  // hosts. A second core DNS lookup must not reach VM metadata/private hosts.
  if (!net.isIP(original)) {
    if (outbound.tls?.enabled && !outbound.tls.server_name) outbound.tls.server_name = original;
    const transport = outbound.transport;
    if (transport?.type === "ws") {
      transport.headers ||= {};
      if (!Object.keys(transport.headers).some(key => key.toLowerCase() === "host"))
        transport.headers.Host = [80,443].includes(outbound.server_port) ? original : targetAuthority(original,outbound.server_port);
    } else if (transport?.type === "http" && !transport.host?.length) transport.host = [original];
    else if (transport?.type === "httpupgrade" && !transport.host) transport.host = original;
  }
  return copy;
}
export function nodeDigest(nodes) {
  return hash(JSON.stringify([...nodes].sort((a, b) => a.id.localeCompare(b.id)).map(n => [n.id, n.outbound])));
}
export function coreConfig(nodes, ports) {
  const inbounds = [], outbounds = [], rules = [];
  for (const [index, node] of nodes.entries()) {
    const outbound = structuredClone(node.outbound);
    if (!protocols.has(outbound.type) || outbound.detour || typeof outbound.server !== "string" ||
      !Number.isInteger(outbound.server_port) || outbound.server_port < 1 || outbound.server_port > 65535 ||
      /"(?:certificate_path|key_path|private_key_path|ca_path)"\s*:/.test(JSON.stringify(outbound))) throw failure("Unsupported upstream node");
    const inbound = "entry-" + index, tag = "upstream-" + index;
    outbound.tag = tag;
    inbounds.push({ type: "http", tag: inbound, listen: "127.0.0.1", listen_port: ports.get(node.id) });
    outbounds.push(outbound);
    rules.push({ inbound: [inbound], action: "route", outbound: tag });
  }
  return { log: { disabled: true }, inbounds, outbounds, route: { rules: [...rules, { action: "reject" }] } };
}
async function port() {
  const listener = net.createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
  const value = listener.address().port; await new Promise(resolve => listener.close(resolve)); return value;
}
function command(binary, args, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: "ignore" });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(failure("Core validation timed out")); }, timeout);
    child.once("error", () => { clearTimeout(timer); reject(failure("Core executable unavailable")); });
    child.once("exit", code => { clearTimeout(timer); code === 0 ? resolve() : reject(Object.assign(failure("Upstream configuration failed core validation"), { configurationFailure: true })); });
  });
}
async function listening(port, child) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (child.exitCode !== null || child.signalCode !== null) throw failure("Core failed to start");
    if (await new Promise(resolve => { const s = net.connect({ host: "127.0.0.1", port }); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); })) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw failure("Core listener unavailable");
}
export class CoreManager {
  constructor({ binary = "sing-box", directory = os.tmpdir(), drainMilliseconds = 60000, pinNode = pinUpstream } = {}) {
    Object.assign(this, { binary, directory, drainMilliseconds }); this.current = null; this.runs = new Set(); this.stopped = false; this.appliedNodeDigest = null; this.excludedNodeIds = new Set();
    this.onProcessExit = () => { for (const run of this.runs) run.child.kill("SIGTERM"); };
    process.once("exit", this.onProcessExit);
    this.pinNode = pinNode; this.pinCache = new Map();
  }
  async prepare(nodes) {
    const pinned = [], rejected = new Set(), pending = [...nodes.values()];
    let offset = 0;
    await Promise.all(Array.from({length:Math.min(8,pending.length)},async () => {
      while (offset < pending.length) {
        const node = pending[offset++], source = hash(JSON.stringify(node.outbound));
        let entry = this.pinCache.get(node.id);
        if (!entry || entry.source !== source || entry.expires <= Date.now()) {
          let value = null; try { value = await this.pinNode(node); } catch {}
          entry = { source, value, expires:Date.now()+60000 }; this.pinCache.set(node.id,entry);
        }
        if (entry.value) pinned.push(entry.value); else rejected.add(node.id);
      }
    }));
    for (const key of this.pinCache.keys()) if (!nodes.has(key)) this.pinCache.delete(key);
    const list = pinned.sort((a,b)=>a.id.localeCompare(b.id));
    const digest = hash(nodeDigest(list) + JSON.stringify([...rejected].sort()));
    if (this.appliedNodeDigest === digest && (!this.current || this.current.running)) return { run: this.current, changed: false };
    if (!list.length) return { run: null, changed: true, digest, excludedNodeIds: rejected };
    const directory = await fs.mkdtemp(path.join(this.directory, "relay-browser-core-"));
    await fs.chmod(directory, 0o700); const file = path.join(directory, "config.json");
    const ports = new Map(); const used = new Set();
    let child, run;
    try {
      for (const node of list) { let p = await port(); while (used.has(p)) p = await port(); ports.set(node.id, p); used.add(p); }
      const excludedNodeIds = new Set(rejected); let usable = list;
      try {
        await fs.writeFile(file, JSON.stringify(coreConfig(list, ports)), { mode: 0o600 });
        await command(this.binary, ["check", "-c", file]);
      } catch (error) {
        // A malformed outbound must not disable every other employee's route.
        // Binary/timeout failures remain whole-core errors, never mislabeled as
        // node incompatibility. Unsupported fields are checked one node at a time.
        if (!error.configurationFailure && error.message !== "Unsupported upstream node") throw error;
        for (const node of list) {
          try {
            await fs.writeFile(file, JSON.stringify(coreConfig([node], ports)), { mode: 0o600 });
            await command(this.binary, ["check", "-c", file]);
          } catch (single) {
            if (!single.configurationFailure && single.message !== "Unsupported upstream node") throw single;
            excludedNodeIds.add(node.id);
          }
        }
        usable = list.filter(node => !excludedNodeIds.has(node.id));
        if (!usable.length) { await fs.rm(directory, { recursive: true, force: true }); return { run: null, changed: true, digest, excludedNodeIds }; }
        await fs.writeFile(file, JSON.stringify(coreConfig(usable, ports)), { mode: 0o600 });
        await command(this.binary, ["check", "-c", file]);
      }
      const availablePorts = new Map([...ports].filter(([id]) => !excludedNodeIds.has(id)));
      if (this.stopped) throw failure("Gateway stopped");
      child = spawn(this.binary, ["run", "-c", file], { stdio: "ignore" });
      let spawnError;
      child.once("error", () => { spawnError = true; });
      run = { id: crypto.randomUUID(), digest, ports: availablePorts, child, directory, sockets: new Set(), running: true, retired: false };
      this.runs.add(run);
      child.once("exit", () => { run.running = false; for (const socket of run.sockets) socket.destroy(); });
      await Promise.all([...availablePorts.values()].map(p => listening(p, child)));
      if (spawnError || this.stopped) throw failure("Core failed to start");
      return { run, changed: true, digest, excludedNodeIds };
    } catch (error) {
      if (run) this.runs.delete(run);
      child?.kill("SIGTERM"); await fs.rm(directory, { recursive: true, force: true }); throw error;
    }
  }
  commit(candidate) {
    if (!candidate.changed) return;
    this.appliedNodeDigest = candidate.digest; this.excludedNodeIds = candidate.excludedNodeIds || new Set();
    const old = this.current; this.current = candidate.run;
    if (old) { old.retired = true; old.timer = setTimeout(() => this.retire(old), this.drainMilliseconds); old.timer.unref(); this.maybeRetire(old); }
  }
  acquire(nodeId, socket) {
    const run = this.current; const port = run?.ports.get(nodeId);
    if (!run?.running || !port) throw failure("Selected upstream unavailable", 503);
    run.sockets.add(socket);
    socket.once("close", () => { run.sockets.delete(socket); this.maybeRetire(run); });
    return port;
  }
  maybeRetire(run) { if (run.retired && !run.sockets.size) this.retire(run); }
  retire(run) {
    if (run.retiring) return run.retiring;
    if (!this.runs.has(run)) return Promise.resolve();
    run.retiring = (async () => {
      clearTimeout(run.timer); for (const socket of run.sockets) socket.destroy();
      run.child.kill("SIGTERM");
      const force = setTimeout(() => run.child.kill("SIGKILL"), 1500); force.unref();
      if (run.child.exitCode === null && run.child.signalCode === null) await once(run.child, "exit").catch(() => {});
      clearTimeout(force); await fs.rm(run.directory, { recursive: true, force: true }); this.runs.delete(run);
    })();
    return run.retiring;
  }
  async stop() { this.stopped = true; this.current = null; await Promise.all([...this.runs].map(run => this.retire(run))); process.removeListener("exit", this.onProcessExit); }
}

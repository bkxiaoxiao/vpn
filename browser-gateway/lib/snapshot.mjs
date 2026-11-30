import { EventEmitter } from "node:events";
import { equalHash, failure, proxyCredentials } from "./security.mjs";

const stamp = value => typeof value === "number" ? value : Date.parse(value);
export function validateSnapshot(raw, now = Date.now()) {
  const issued = stamp(raw?.issuedAt), expires = stamp(raw?.expiresAt);
  if (raw?.version !== 1 || !Number.isFinite(issued) || !Number.isFinite(expires) ||
    issued > now + 5000 || expires <= now || expires - issued > 60000 || expires <= issued ||
    typeof raw.digest !== "string" || raw.digest.length > 200 ||
    !Array.isArray(raw.nodes) || raw.nodes.length > 2000 || !Array.isArray(raw.clients) || raw.clients.length > 10000)
    throw failure("Invalid gateway snapshot");
  const nodes = new Map();
  for (const node of raw.nodes) {
    if (!node || typeof node.id !== "string" || !node.id || node.id.length > 200 || nodes.has(node.id) ||
      !node.outbound || typeof node.outbound !== "object" || Array.isArray(node.outbound)) throw failure("Invalid gateway node");
    nodes.set(node.id, node);
  }
  const clients = new Map(), usernames = new Set();
  for (const client of raw.clients) {
    const until = stamp(client?.expiresAt);
    if (!client || typeof client.id !== "string" || !client.id || client.id.length > 200 || clients.has(client.id) ||
      typeof client.username !== "string" || !client.username || client.username.length > 200 || usernames.has(client.username) ||
      typeof client.passwordHash !== "string" || !/^[a-f0-9]{64}$/.test(client.passwordHash) ||
      !Array.isArray(client.allowedNodeIds) || client.allowedNodeIds.length > 2000 ||
      !client.allowedNodeIds.includes(client.selectedNodeId) || !nodes.has(client.selectedNodeId) ||
      !client.allowedNodeIds.every(id => typeof id === "string" && nodes.has(id)) ||
      !Number.isFinite(until) || until <= now || typeof client.version !== "string" || !client.version || client.version.length > 200)
      throw failure("Invalid gateway client");
    usernames.add(client.username); clients.set(client.id, { ...client, expires: until });
  }
  return { nodes, clients, issued, expires, digest: raw.digest };
}

export class SnapshotState extends EventEmitter {
  constructor({ now = Date.now } = {}) {
    super(); this.now = now; this.current = null; this.usernames = new Map(); this.revision = 0;
  }
  apply(snapshot) {
    const previous = this.current;
    this.current = snapshot; this.revision++;
    this.usernames = new Map([...snapshot.clients.values()].map(client => [client.username, client]));
    for (const old of previous?.clients.values() || []) {
      const next = snapshot.clients.get(old.id);
      if (!next || next.version !== old.version || next.username !== old.username || next.passwordHash !== old.passwordHash ||
        next.selectedNodeId !== old.selectedNodeId || !next.allowedNodeIds.includes(old.selectedNodeId)) this.emit("revoke", old.id);
    }
    this.sweep();
  }
  sweep() {
    if (!this.current) return;
    if (this.current.expires <= this.now()) { this.current = null; this.usernames.clear(); this.emit("revokeAll"); return; }
    for (const client of this.current.clients.values()) if (client.expires <= this.now()) {
      this.current.clients.delete(client.id); this.usernames.delete(client.username); this.emit("revoke", client.id);
    }
  }
  authorize(header) {
    this.sweep();
    if (!this.current) throw failure("Gateway authorization unavailable", 503);
    const supplied = proxyCredentials(header);
    const client = supplied && this.usernames.get(supplied.username);
    if (!client || client.expires <= this.now() || !equalHash(supplied.passwordHash, client.passwordHash) ||
      !client.allowedNodeIds.includes(client.selectedNodeId)) throw failure("Proxy authentication required", 407);
    return client;
  }
  confirm(client) {
    this.sweep();
    const current = this.current?.clients.get(client.id);
    if (!current || current.expires <= this.now() || current.version !== client.version ||
      current.passwordHash !== client.passwordHash || current.selectedNodeId !== client.selectedNodeId) throw failure("Proxy authorization changed", 407);
  }
  leases() {
    this.sweep();
    return this.current ? [...this.current.clients.values()].filter(c => c.expires > this.now()).map(({ id, version }) => ({ id, version })) : [];
  }
}

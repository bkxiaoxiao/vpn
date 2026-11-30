import { validateSnapshot } from "./snapshot.mjs";

export class ControlPoller {
  constructor({ base, token, state, core, fetcher = fetch, intervalMilliseconds = 5000, now = Date.now }) {
    Object.assign(this, { base, token, state, core, fetcher, intervalMilliseconds, now }); this.timer = null; this.stopped = false; this.active = null; this.lastError = "";
  }
  async request(path, body) {
    const response = await this.fetcher(this.base + "/api/browser-gateway/" + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + this.token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000), redirect: "error",
    });
    if (!response.ok) throw Error("Control service unavailable");
    if (path === "snapshot") {
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw Error("Snapshot too large");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    return null;
  }
  async tick() {
    if (this.active) return this.active;
    this.active = this.update().finally(() => { this.active = null; });
    return this.active;
  }
  async update() {
    let digest = this.state.current?.digest || "";
    try {
      const snapshot = validateSnapshot(await this.request("snapshot"), this.now()); digest = snapshot.digest;
      const candidate = await this.core.prepare(snapshot.nodes);
      if (this.stopped) return;
      if (snapshot.expires <= this.now()) throw Error("Snapshot expired before activation");
      this.core.commit(candidate); this.state.apply(snapshot);
      this.lastError = this.core.excludedNodeIds?.size ? "Some published nodes failed core validation" : "";
      const appliedLeases = this.state.leases().filter(lease => {
        const client = this.state.current.clients.get(lease.id);
        return !this.core.excludedNodeIds?.has(client.selectedNodeId);
      });
      const ready = snapshot.nodes.size === 0 || Boolean(this.core.current?.running);
      // A lost acknowledgement does not invalidate an already applied, unexpired
      // snapshot. Retry on the next poll while its own TTL continues to apply.
      try { await this.request("heartbeat", { digest, ready, ...(this.lastError ? { error: this.lastError } : {}), appliedLeases }); }
      catch { this.lastError = "Gateway acknowledgement temporarily unavailable"; }
    } catch {
      this.lastError = "Gateway configuration or control service unavailable";
      this.state.sweep();
      try { await this.request("heartbeat", { digest, ready: false, error: this.lastError, appliedLeases: [] }); } catch {}
    }
  }
  start() {
    if (this.timer) return;
    void this.tick(); this.timer = setInterval(() => void this.tick(), this.intervalMilliseconds); this.timer.unref();
    this.expiryTimer = setInterval(() => this.state.sweep(), 250); this.expiryTimer.unref();
  }
  async stop() { this.stopped = true; clearInterval(this.timer); clearInterval(this.expiryTimer); await this.active; }
}

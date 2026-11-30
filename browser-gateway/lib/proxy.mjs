import http from "node:http";
import https from "node:https";
import { failure, parseConnect, resolveTarget, targetAuthority } from "./security.mjs";

function headers(original, additions = {}) {
  const blocked = new Set(["proxy-authorization", "proxy-authenticate", "proxy-connection", "connection", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding"]);
  for (const token of (original.connection || "").split(",")) blocked.add(token.trim().toLowerCase());
  return { ...Object.fromEntries(Object.entries(original).filter(([key]) => !blocked.has(key.toLowerCase()))), ...additions };
}
function socketFailure(socket, error) {
  if (socket.destroyed) return;
  const status = [400, 403, 407, 429, 503].includes(error.status) ? error.status : 502;
  const reason = http.STATUS_CODES[status];
  socket.end(`HTTP/1.1 ${status} ${reason}\r\n${status === 407 ? 'Proxy-Authenticate: Basic realm="Relay Enterprise"\r\n' : ''}Connection: close\r\nContent-Length: 0\r\n\r\n`);
}
function responseFailure(res, error) {
  if (res.headersSent) { res.destroy(); return; }
  const status = [400, 403, 407, 429, 503].includes(error.status) ? error.status : 502;
  res.writeHead(status, { ...(status === 407 ? { "proxy-authenticate": 'Basic realm="Relay Enterprise"' } : {}), "cache-control": "no-store", "content-length": "0", connection: "close" }); res.end();
}

export class Connections {
  constructor(state, { maxPerLease = 256, maxTotal = 20000 } = {}) {
    Object.assign(this, { state, maxPerLease, maxTotal }); this.clients = new Map(); this.total = 0;
    state.on("revoke", id => this.close(id)); state.on("revokeAll", () => this.closeAll());
  }
  track(client, socket) {
    const sockets = this.clients.get(client.id) || new Set();
    if (sockets.has(socket)) return;
    if (sockets.size >= this.maxPerLease || this.total >= this.maxTotal) throw failure("Proxy connection limit", 429);
    this.clients.set(client.id, sockets); sockets.add(socket); this.total++;
    socket.once("close", () => { if (sockets.delete(socket)) this.total--; if (!sockets.size && this.clients.get(client.id) === sockets) this.clients.delete(client.id); });
  }
  close(id) { for (const socket of this.clients.get(id) || []) socket.destroy(); }
  closeAll() { for (const id of this.clients.keys()) this.close(id); }
}

export function createProxyServer({ tls, state, core, resolve = resolveTarget, maxPerLease = 256, maxTotal = 20000 }) {
  const connections = new Connections(state, { maxPerLease, maxTotal });
  const listener = (req, res) => void forward(req, res);
  const server = tls ? https.createServer({ ...tls, minVersion: "TLSv1.2", handshakeTimeout: 10000 }, listener) : http.createServer(listener);
  server.headersTimeout = 15000; server.requestTimeout = 30000; server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  server.maxConnections = maxTotal + 1024;
  server.on("clientError", (_error, socket) => socketFailure(socket, failure("Invalid request")));
  server.on("connect", (req, socket, head) => void connect(req, socket, head));
  server.on("upgrade", (_req, socket) => socketFailure(socket, failure("Use CONNECT for encrypted WebSockets")));

  function authorize(req) {
    const client = state.authorize(req.headers["proxy-authorization"]);
    connections.track(client, req.socket); return client;
  }
  async function connect(req, socket, head) {
    let upstream;
    try {
      const client = authorize(req);
      const { host, port } = parseConnect(req.url);
      const pinned = await resolve(host);
      state.confirm(client);
      const entry = core.acquire(client.selectedNodeId, socket);
      upstream = http.request({ host: "127.0.0.1", port: entry, method: "CONNECT", path: targetAuthority(pinned, port), headers: { host: targetAuthority(host, port) }, agent: false });
      upstream.setTimeout(15000, () => upstream.destroy());
      upstream.once("error", () => socketFailure(socket, failure("Upstream unavailable", 502)));
      upstream.once("connect", (response, tunnel, buffered) => {
        if (response.statusCode !== 200) { tunnel.destroy(); socketFailure(socket, failure("Upstream tunnel refused", 502)); return; }
        try { state.confirm(client); } catch (error) { tunnel.destroy(); socketFailure(socket, error); return; }
        socket.setTimeout(0); tunnel.setTimeout(0);
        socket.once("close", () => tunnel.destroy()); tunnel.once("close", () => socket.destroy());
        socket.on("error", () => tunnel.destroy()); tunnel.on("error", () => socket.destroy());
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) tunnel.write(head); if (buffered.length) socket.write(buffered);
        socket.pipe(tunnel); tunnel.pipe(socket);
      });
      socket.once("close", () => upstream.destroy());
      upstream.end();
    } catch (error) { upstream?.destroy(); socketFailure(socket, error); }
  }
  async function forward(req, res) {
    let upstream;
    try {
      const client = authorize(req);
      let target;
      try { target = new URL(req.url); } catch { throw failure("Absolute HTTP URL required"); }
      if (target.protocol !== "http:" || target.username || target.password || target.hash || target.href.length > 16384) throw failure("Use CONNECT for HTTPS");
      const host = target.hostname.replace(/^\[|\]$/g, "");
      const pinned = await resolve(host);
      state.confirm(client);
      const port = Number(target.port || 80);
      target.hostname = pinned.includes(":") ? `[${pinned}]` : pinned;
      const entry = core.acquire(client.selectedNodeId, req.socket);
      upstream = http.request({ host: "127.0.0.1", port: entry, method: req.method, path: target.href,
        headers: headers(req.headers, { host: targetAuthority(host, port), connection: "close" }), agent: false });
      upstream.setTimeout(30000, () => upstream.destroy());
      upstream.once("error", () => responseFailure(res, failure("Upstream unavailable", 502)));
      upstream.once("response", response => {
        try { state.confirm(client); } catch (error) { response.destroy(); responseFailure(res, error); return; }
        res.writeHead(response.statusCode, headers(response.headers, { connection: "close" })); response.pipe(res);
        response.once("error", () => res.destroy());
      });
      req.once("aborted", () => upstream.destroy());
      res.once("close", () => { if (!res.writableFinished) upstream.destroy(); });
      req.pipe(upstream);
    } catch (error) { upstream?.destroy(); responseFailure(res, error); }
  }
  return { server, connections, close: async () => { connections.closeAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

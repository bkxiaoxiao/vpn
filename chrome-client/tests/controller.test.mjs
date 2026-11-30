import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BrowserController, PREFERENCES_KEY, SESSION_KEY, validatePolicy, proxyConfig, serverURL, DEFAULT_SERVER } from "../controller.js";

const id = "lkajbjlcaenibabpgelakmiobigccegk";
const expiry = () => new Date(Date.now() + 8 * 3600000).toISOString();
const clone = value => structuredClone(value);
function area() {
  const data = {};
  return { data, async get(key) { return { [key]: clone(data[key]) }; }, async set(value) { Object.assign(data, clone(value)); }, async setAccessLevel(value) { this.accessLevel = value; } };
}
function fixture({ readyAfter = 0 } = {}) {
  const apiCalls = [], sets = [], clears = [], local = area(), session = area();
  let effective = { levelOfControl: "controllable_by_this_extension", value: { mode: "system" } };
  let failure = 0, gatewayConfigured = true, healthy = true, connected = false, routeId = "a", leaseId = "lease-test", polls = 0, exchanges = 0, flowURL;
  const policy = () => ({ authentication: "feishu", revision: 3, expiresAt: expiry(), deviceId: "device-test",
    routes: [{ id: "a", name: "US A", protocol: "vless" }, { id: "b", name: "JP B", protocol: "shadowsocks" }],
    resourcePools: [{ id: "us", name: "US", routes: ["a"] }, { id: "jp", name: "JP", routes: ["b"] }], excludedRoutes: [],
    gateway: { configured: gatewayConfigured, ready: healthy, host: "gateway.example.com", port: 443 },
    connection: { enabled: connected, ready: connected && healthy && polls >= readyAfter, routeId: connected ? routeId : "", leaseId: connected ? leaseId : "" } });
  const chrome = {
    runtime: { id }, storage: { local, session }, alarms: { created: [], async create(...args) { this.created.push(args); } },
    identity: {
      getRedirectURL: path => `https://${id}.chromiumapp.org/${path}`,
      async launchWebAuthFlow(value) { flowURL = value;return `https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`; },
    },
    proxy: { settings: { async get() { return clone(effective); }, async set(value) { sets.push(clone(value));effective = { levelOfControl: "controlled_by_this_extension", value: value.value }; },
      async clear(value) { clears.push(clone(value));if (effective.levelOfControl === "controlled_by_this_extension") effective = { levelOfControl: "controllable_by_this_extension", value: { mode: "system" } }; } } },
  };
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname; const body = options.body ? JSON.parse(options.body) : undefined;apiCalls.push({ path, body, headers: options.headers });
    if (failure && !path.includes("/auth/")) return new Response(JSON.stringify({ error: failure === 403 ? "设备已停用" : "服务暂时不可用" }), { status: failure });
    let result;
    if (path.endsWith("/auth/start")) result = { authorizationURL: DEFAULT_SERVER + "/auth/desktop/start?state=test-only", transactionId: "test-transaction" };
    else if (path.endsWith("/auth/exchange")) { exchanges++;result = { authentication: "feishu", token: "secret-token", name: "测试员工", deviceId: "device-test", expiresAt: expiry() }; }
    else if (path.endsWith("/session/renew")) result = { authentication: "feishu", name: "测试员工", deviceId: "device-test", expiresAt: expiry() };
    else if (path.endsWith("/connect")) { connected = true;routeId = body.routeId;polls = 0;result = { ...policy(), proxy: { scheme: "https", host: "gateway.example.com", port: 443, username: "secret-user", password: "secret-password", expiresAt: expiry() } }; }
    else if (path.endsWith("/select")) { routeId = body.routeId;polls = 0;result = policy(); }
    else if (path.endsWith("/disconnect") || path.endsWith("/logout")) { connected = false;result = { ok: true }; }
    else if (path.endsWith("/policy")) { polls++;result = policy(); }
    else throw new Error("Unexpected endpoint " + path);
    return new Response(JSON.stringify(result), { status: 200 });
  };
  const controller = new BrowserController(chrome, { fetcher, sleep: async () => {} });
  return { controller, chrome, apiCalls, sets, clears, policy,
    healthy(value) { healthy = value; },
    fail(status) { failure = status; }, gateway(value) { gatewayConfigured = value; }, control(value) { effective = value; },
    get exchanges() { return exchanges; }, get flowURL() { return flowURL; }, get polls() { return polls; }, changeLease() { leaseId = "rotated"; } };
}

test("manifest public key fixes a distinct enterprise extension ID, disables incognito and has no native dependency", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
  const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
  assert.equal([...hex].map(c => String.fromCharCode(97 + parseInt(c, 16))).join(""), id);
  assert.equal(manifest.incognito, "not_allowed");assert.ok(!manifest.permissions.includes("nativeMessaging"));
});
test("PKCE flow binds callback and stores secrets only in trusted session storage", async () => {
  const f = fixture();const state = await f.controller.login();
  assert.equal(state.authenticated, true);assert.equal(state.busy, false);assert.equal(state.name, "测试员工");
  assert.deepEqual(f.chrome.storage.session.accessLevel, { accessLevel: "TRUSTED_CONTEXTS" });
  const start = f.apiCalls.find(c => c.path.endsWith("/auth/start"));const exchange = f.apiCalls.find(c => c.path.endsWith("/auth/exchange"));
  assert.equal(start.body.extensionId, id);assert.equal(start.body.challenge, createHash("sha256").update(exchange.body.verifier).digest("base64url"));
  assert.equal(f.flowURL.interactive, true);assert.equal(start.headers.authorization, undefined);
  assert.deepEqual(Object.keys(f.chrome.storage.local.data[PREFERENCES_KEY]).sort(), ["installationId", "serverAddress"]);
  assert.equal(f.chrome.storage.session.data[SESSION_KEY].token, "secret-token");
  assert.ok(!JSON.stringify(state).includes("secret-token"));assert.ok(!JSON.stringify(f.chrome.storage.local.data).includes("secret"));
});
test("mismatched and duplicated callbacks cannot exchange tickets", async () => {
  for (const url of [
    `https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=wrong`,
    `https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&ticket=duplicate&transaction=test-transaction`,
    `https://evil.example/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`,
  ]) {
    const f = fixture();f.chrome.identity.launchWebAuthFlow = async () => url;
    assert.equal((await f.controller.login()).authenticated, false);assert.equal(f.exchanges, 0);
  }
});
test("connect waits for acknowledged gateway route then applies only regular_only HTTPS PAC", async () => {
  const f = fixture({ readyAfter: 3 });await f.controller.login();const state = await f.controller.connect();
  assert.equal(state.connected, true);assert.ok(f.polls >= 3);assert.equal(f.sets.length, 1);
  assert.equal(f.sets[0].scope, "regular_only");const config = f.sets[0].value;
  assert.equal(config.mode, "pac_script");assert.equal(config.pacScript.mandatory, true);
  const findProxy = new Function(config.pacScript.data + ";return FindProxyForURL;")();
  assert.equal(findProxy("https://example.com", "example.com"), "HTTPS gateway.example.com:443");
  assert.equal(findProxy(DEFAULT_SERVER, new URL(DEFAULT_SERVER).hostname), "DIRECT");
  assert.equal(findProxy("https://accounts.feishu.cn", "accounts.feishu.cn"), "DIRECT");
  const serialized = JSON.stringify(await f.controller.publicState());for (const secret of ["secret-token", "secret-password", "secret-user"]) assert.ok(!serialized.includes(secret));
});
test("proxy credentials are staged before Chrome emits its first challenge", async () => {
  const f = fixture();await f.controller.login();
  const original = f.chrome.proxy.settings.set;
  f.chrome.proxy.settings.set = async value => {
    const response = await f.controller.proxyCredentials({ isProxy: true, requestId: "early", challenger: { host: "gateway.example.com", port: 443 } });
    assert.equal(response.authCredentials.password, "secret-password");
    return original(value);
  };
  assert.equal((await f.controller.connect()).connected, true);
});
test("pool filtering preserves actual active route and selection is per-user without changing Chrome proxy", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();
  const switchedPool = await f.controller.choosePool("jp");assert.equal(switchedPool.activeRouteId, "a");assert.equal(switchedPool.selectedRouteId, "b");
  const selected = await f.controller.chooseRoute("b");assert.equal(selected.activeRouteId, "b");assert.equal(f.sets.length, 1);
  assert.deepEqual(f.apiCalls.find(c => c.path.endsWith("/select")).body, { routeId: "b" });
  await f.controller.chooseRoute("unauthorized");assert.equal(f.apiCalls.filter(c => c.path.endsWith("/select")).length, 1);
});
test("proxy credentials only answer matching proxy challenges and retries are bounded", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();
  const details = { isProxy: true, requestId: "one", challenger: { host: "gateway.example.com", port: 443 } };
  assert.deepEqual(await f.controller.proxyCredentials({ ...details, isProxy: false }), {});
  assert.deepEqual(await f.controller.proxyCredentials({ ...details, challenger: { host: "evil.example", port: 443 } }), {});
  assert.deepEqual(await f.controller.proxyCredentials({ ...details, challenger: { host: "gateway.example.com", port: 80 } }), {});
  assert.deepEqual((await f.controller.proxyCredentials(details)).authCredentials, { username: "secret-user", password: "secret-password" });
  await f.controller.proxyCredentials(details);assert.deepEqual(await f.controller.proxyCredentials(details), { cancel: true });
  f.controller.finishRequest("one");assert.ok((await f.controller.proxyCredentials(details)).authCredentials);
});
test("temporary service error preserves login and valid connection, authoritative revocation clears both", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();f.fail(503);await f.controller.maintain();
  let state = await f.controller.publicState();assert.equal(state.authenticated, true);assert.equal(state.connected, true);
  f.fail(403);await f.controller.maintain();state = await f.controller.publicState();assert.equal(state.authenticated, false);assert.equal(state.connected, false);
  assert.equal(f.chrome.storage.session.data[SESSION_KEY].proxy, null);assert.ok(f.clears.every(c => c.scope === "regular_only"));
});
test("temporary gateway heartbeat failure preserves the same valid lease and recovers without resetting proxy", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();const clears = f.clears.length;
  f.healthy(false);await f.controller.maintain();let state = await f.controller.publicState();
  assert.equal(state.connected, true);assert.equal(state.activeRouteId, "a");assert.match(state.message, /等待恢复/);assert.equal(f.clears.length, clears);
  f.healthy(true);await f.controller.maintain();state = await f.controller.publicState();
  assert.equal(state.connected, true);assert.match(state.message, /连接正常/);assert.equal(f.sets.length, 1);
  f.changeLease();await f.controller.maintain();assert.equal((await f.controller.publicState()).connected, false);
});
test("connect ACK timeout cancels the orphan lease without logging out", async () => {
  const f = fixture({ readyAfter: Infinity });await f.controller.login();const state = await f.controller.connect();
  assert.equal(state.connected, false);assert.equal(state.authenticated, true);assert.equal(f.sets.length, 0);
  assert.ok(f.apiCalls.some(c => c.path.endsWith("/disconnect")));assert.equal(f.policy().connection.enabled, false);
});
test("logout while connect is pending prevents late proxy installation and cleans the old lease", async () => {
  const f = fixture();await f.controller.login();const original = f.controller.fetcher;let resume;
  f.controller.fetcher = async (url, options) => {
    const response = await original(url, options);
    if (new URL(url).pathname.endsWith("/connect")) await new Promise(resolve => { resume = resolve; });
    return response;
  };
  const connecting = f.controller.connect();while (!resume) await new Promise(resolve => setImmediate(resolve));
  await f.controller.logout();resume();await connecting;
  assert.equal((await f.controller.publicState()).authenticated, false);assert.equal(f.sets.length, 0);
  assert.equal(f.apiCalls.filter(c => c.path.endsWith("/disconnect")).at(-1).headers.authorization, "Bearer secret-token");
});
test("expired policy on service failure stops traffic while preserving login for retry", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();f.controller.session.policy.expiresAt = new Date(Date.now() - 1).toISOString();f.fail(503);
  await f.controller.maintain();const state = await f.controller.publicState();assert.equal(state.authenticated, true);assert.equal(state.connected, false);
});
test("extension worker restart recovers session, browser restart clears own settings without overwriting others", async () => {
  const f = fixture();await f.controller.login();await f.controller.connect();
  const resumed = new BrowserController(f.chrome, { fetcher: async () => { throw Error("unused"); } });
  assert.equal((await resumed.publicState()).connected, true);
  f.control({ levelOfControl: "controlled_by_other_extensions", value: { mode: "fixed_servers", rules: { singleProxy: { host: "other.example" } } } });
  await resumed.restart();assert.equal((await resumed.publicState()).authenticated, false);assert.equal(f.sets.length, 1);
  assert.equal((await f.chrome.proxy.settings.get()).value.rules.singleProxy.host, "other.example");
});
test("other extension and enterprise-policy proxy control cannot be replaced", async () => {
  for (const levelOfControl of ["controlled_by_other_extensions", "not_controllable"]) {
    const f = fixture();await f.controller.login();f.control({ levelOfControl, value: { mode: "system" } });
    const state = await f.controller.connect();assert.equal(state.connected, false);assert.equal(state.authenticated, true);assert.equal(f.sets.length, 0);
    assert.ok(f.apiCalls.some(c => c.path.endsWith("/disconnect")));
  }
});
test("logout during interactive OAuth discards late completion and token", async () => {
  const f = fixture();let resolve;f.chrome.identity.launchWebAuthFlow = () => new Promise(r => { resolve = r; });
  const login = f.controller.login();while (!resolve) await new Promise(r => setImmediate(r));
  await f.controller.logout();resolve(`https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`);
  await login;assert.equal((await f.controller.publicState()).authenticated, false);assert.equal(f.exchanges, 0);
});
test("malformed policy and non-HTTPS control addresses are rejected without downgrading authentication", () => {
  const f = fixture();const p = f.policy();p.resourcePools[0].routes.push("foreign");assert.throws(() => validatePolicy(p), /未授权/);
  for (const value of ["http://example.com", "https://user:pass@example.com", "https://example.com/path", "https://example.com?token=x"]) assert.throws(() => serverURL(value));
  const config = proxyConfig({ host: "gateway.example.com", port: 443 }, DEFAULT_SERVER, id);assert.ok(!config.pacScript.data.includes("; DIRECT"));
});

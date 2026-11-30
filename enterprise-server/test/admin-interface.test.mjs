import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

async function interfaceFixture() {
  const elements = new Map();
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      innerHTML: "", textContent: "", value: "", checked: false,
      classList: { add() {}, remove() {} }, focus() {},
      querySelector() { return null; },
    });
    return elements.get(selector);
  };
  const calls = [];
  const fixture = {
    settings: { workspace: "Example", limit: 3, interval: 30, grace: 4, deliveryMode: "gateway" },
    environment: { local: true, database: "sqlite", feishu: true, deployed: false },
    resources: [{ id: "resource", name: "采购订阅", vendor: "供应商", sourceType: "subscription", format: "Clash", status: "已解析", nodeCount: 1,
      subscriptionInfo: { available: true, remainingBytes: 1073741824, usedBytes: 1073741824, totalBytes: 2147483648, checkedAt: "2026-11-30T01:00:00Z" },
      nodeDetails: [{ id: "node", name: "Tokyo", protocol: "vless", server: "edge.example.com", port: 443 }] }],
    deletedResources: [],
    pools: [{ id: "pool", name: "办公", desc: "", count: 1, members: 1, sourceIds: ["resource"] }],
    employees: [{ id: "employee", name: "员工甲", dept: "IT", openId: "ou_test", enabled: true, directoryState: "active", poolIds: ["pool"], devices: [{ id: "device", name: "Mac", platform: "macOS", ackStage: "applied", ackRevision: 1 }] }],
    releases: [{ id: "release", revision: 1 }], logs: [],
    feishu: { configured: true, adminIds: [], administrators: [], departments: [] },
    browserGateway: { configured: false, enabled: false, ready: false, extensionId: "lkajbjlcaenibabpgelakmiobigccegk" },
  };
  const context = vm.createContext({
    console, URLSearchParams, Date,
    location: { hash: "", origin: "https://control.example.com" },
    navigator: { clipboard: { writeText() {} } },
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, activeElement: null, title: "" },
    window: { addEventListener() {}, scrollTo() {} },
    setTimeout: () => 1, clearTimeout() {},
    FormData: class {
      constructor(target) { this.values = target.formEntries || []; }
      [Symbol.iterator]() { return this.values[Symbol.iterator](); }
    },
    fixture,
    fetch: async (path, options = {}) => {
      calls.push({ path, ...options });
      const body = path === "/api/bootstrap" ? fixture
        : path === "/api/browser-gateway/config" ? { configured: true, token: "test-only-private-gateway-token" } : {};
      return { ok: true, json: async () => structuredClone(body) };
    },
  });
  vm.runInContext(await readFile(new URL("../public/app.js", import.meta.url), "utf8"), context);
  vm.runInContext((await readFile(new URL("../public/management.js", import.meta.url), "utf8")).replace(/\binit\(\);\s*$/, ""), context);
  vm.runInContext('state=fixture;me={local:true,name:"管理员"};', context);
  return { context, calls, fixture, element, evaluate: (code) => vm.runInContext(code, context) };
}

test("admin views no longer depend on employee metering and retain resource, grant and Feishu controls", async () => {
  const a = await interfaceFixture();
  const navigation = JSON.parse(a.evaluate("JSON.stringify(navs.map(n=>n[0]))"));
  assert.deepEqual(navigation, ["overview", "resources", "pools", "employees", "releases", "audit", "feishu", "settings"]);
  for (const page of navigation) {
    a.evaluate(`page=${JSON.stringify(page)};render()`);
    assert.doesNotMatch(a.element("#main").innerHTML, /员工用量排行|区间用量|计量网关|暂无计量采样/);
  }
  a.evaluate('page="employees";render()');
  assert.match(a.element("#main").innerHTML, /批量授权 \/ 分配资源/);
  assert.match(a.element("#main").innerHTML, /员工甲/);
  a.evaluate('page="resources";render()');
  const resources = a.element("#main").innerHTML;
  assert.match(resources, /剩余 1\.00 GiB/);
  for (const action of ["edit-resource", "delete-resource", "edit-node", "delete-node"]) assert.ok(resources.includes(`data-${action}`));
  a.evaluate("resourceDetails(state.resources[0])");
  assert.match(a.element("#overlay").innerHTML, /data-inspect-resource/);
  a.evaluate('page="usage";render()');
  assert.equal(a.evaluate("page"), "overview");
  a.evaluate('page="gateways";render()');
  assert.equal(a.evaluate("page"), "overview");
});

test("bootstrap refresh makes no legacy usage request", async () => {
  const a = await interfaceFixture();
  await a.evaluate("reload()");
  assert.deepEqual(a.calls.map(c => c.path), ["/api/bootstrap"]);
});

test("workspace save preserves existing desktop delivery mode without exposing the retired selector", async () => {
  const a = await interfaceFixture();
  assert.doesNotMatch(a.evaluate("settings()"), /name="deliveryMode"/);
  a.element("#settings-form").formEntries = [["workspace", "Example"], ["interval", "30"], ["limit", "3"], ["grace", "4"]];
  await a.evaluate('actions["save-settings"]()');
  const request = a.calls.find(c => c.path === "/api/settings");
  assert.equal(request.method, "PUT");
  assert.deepEqual(JSON.parse(request.body), { workspace: "Example", interval: 30, limit: 3, grace: 4, deliveryMode: "gateway" });
});

test("browser gateway configuration shows one-time credentials only in its private result dialog", async () => {
  const a = await interfaceFixture();
  await a.evaluate('saveBrowserGateway({host:"proxy.example.com",port:443,enabled:true})');
  const request = a.calls.find(c => c.path === "/api/browser-gateway/config");
  assert.equal(request.method, "POST");
  assert.deepEqual(JSON.parse(request.body), { host: "proxy.example.com", port: 443, enabled: true });
  assert.match(a.element("#overlay").innerHTML, /test-only-private-gateway-token/);
  assert.doesNotMatch(a.element("#main").innerHTML, /test-only-private-gateway-token/);
  assert.equal(a.fixture.browserGateway.token, undefined);
  a.evaluate("close()");
  assert.equal(a.element("#overlay").innerHTML, "");
});

test("first browser gateway setup defaults enabled while existing disabled configuration stays disabled", async () => {
  const a = await interfaceFixture();
  a.evaluate("configureBrowserGateway()");
  const first = a.element("#overlay").innerHTML.match(/<select name="enabled">([\s\S]*?)<\/select>/)?.[1];
  assert.match(first, /<option value="true" selected>启用<\/option>/);
  assert.doesNotMatch(first, /<option value="false" selected>/);
  a.fixture.browserGateway = { configured: true, enabled: false, ready: false, host: "proxy.example.com", port: 443 };
  a.evaluate("configureBrowserGateway()");
  const existing = a.element("#overlay").innerHTML.match(/<select name="enabled">([\s\S]*?)<\/select>/)?.[1];
  assert.match(existing, /<option value="false" selected>停用<\/option>/);
});

test("one-time gateway token stays visible when bootstrap refresh fails after a successful save", async () => {
  const a = await interfaceFixture();
  const fetch = a.context.fetch;
  a.context.fetch = async (path, options) => {
    if (path === "/api/bootstrap") {
      // The credential must already be reviewable before a subsequent request
      // can fail: the service only retains its hash and cannot show it again.
      assert.match(a.element("#overlay").innerHTML, /test-only-private-gateway-token/);
      throw new Error("Test-only refresh failure");
    }
    return fetch(path, options);
  };
  await a.evaluate('saveBrowserGateway({host:"proxy.example.com",port:443,enabled:true})');
  assert.match(a.element("#overlay").innerHTML, /test-only-private-gateway-token/);
  assert.match(a.element("#toast").textContent, /配置已保存，页面刷新失败/);
  assert.equal(a.fixture.browserGateway.token, undefined);
  a.evaluate("close()");
  assert.equal(a.element("#overlay").innerHTML, "");
});

test("browser gateway status distinguishes disabled from healthy and escapes public fields", async () => {
  const a = await interfaceFixture();
  a.fixture.browserGateway = { configured: true, enabled: false, ready: true, host: '<script>alert(1)</script>', port: 443, error: '<img src=x onerror=alert(1)>' };
  assert.match(a.evaluate("browserGatewayStatus()"), /已停用/);
  const card = a.evaluate("browserGatewayCard()");
  assert.ok(card.includes("&lt;script&gt;"));
  assert.doesNotMatch(card, /<script>|<img src=x/);
  assert.match(card, /浏览器代理网关/);
  assert.match(card, /Cloud Run/);
});

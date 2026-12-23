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
    browserClient: { mode: "direct", extensionId: "lkajbjlcaenibabpgelakmiobigccegk", supportedProtocols: ["HTTP", "HTTPS", "SOCKS4/5（无认证）"] },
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
      const body = path === "/api/bootstrap" ? fixture : {};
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
    assert.doesNotMatch(a.element("#main").innerHTML, /员工用量排行|区间用量|计量网关|暂无计量采样|浏览器代理网关|browser-gateway/);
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
  assert.deepEqual(JSON.parse(request.body), { workspace: "Example", interval: 30, limit: 3, grace: 4, deliveryMode: "gateway", autoSync: false });
});

test("Chrome direct setup explains supported nodes and requires no remote gateway configuration", async () => {
  const a = await interfaceFixture();
  const card = a.evaluate("browserClientCard()");
  assert.match(card, /Chrome 浏览器扩展/);
  assert.match(card, /纯扩展直连/);
  assert.match(card, /HTTP、HTTPS、SOCKS4\/5（无认证）/);
  assert.match(card, /无需额外服务器/);
  assert.match(card, /当前 Chrome 配置文件的普通窗口/);
  assert.match(card, /带认证的 SOCKS、SOCKS\+TLS 及 SS\/VLESS/);
  assert.doesNotMatch(card, /data-action=|网关|token|password|name="host"|name="port"/);
  assert.equal(a.evaluate('actions["browser-gateway-config"]'), undefined);
  assert.equal(a.evaluate('actions["browser-gateway-rotate"]'), undefined);
  a.evaluate('actions.guide()');
  assert.match(a.element("#overlay").innerHTML, /无需额外服务器/);
  assert.doesNotMatch(a.element("#overlay").innerHTML, /网关/);
  assert.equal(a.calls.length, 0);
});

test("direct extension metadata is escaped and stale gateway metadata is ignored", async () => {
  const a = await interfaceFixture();
  a.fixture.browserClient = { mode: "direct", extensionId: '<script>alert(1)</script>', supportedProtocols: ['<img src=x onerror=alert(1)>'] };
  a.fixture.browserGateway = { configured: true, token: "must-not-render", host: "old-proxy.example.com" };
  const card = a.evaluate("browserClientCard()");
  assert.ok(card.includes("&lt;script&gt;"));
  assert.ok(card.includes("&lt;img"));
  assert.doesNotMatch(card, /<script>|<img src=x|must-not-render|old-proxy/);
  delete a.fixture.browserClient;
  assert.match(a.evaluate("browserClientCard()"), /HTTP、HTTPS、SOCKS4\/5（无认证）/);
});

test("resource pool client scope can be configured explicitly and appears on the pool card", async () => {
  const a=await interfaceFixture();
  a.fixture.pools[0].clientScope="chrome";
  a.evaluate('page="pools";render()');
  assert.match(a.element("#main").innerHTML,/仅 Chrome 扩展/);
  a.evaluate("editPool(state.pools[0])");
  const form=a.element("#overlay").innerHTML;
  assert.match(form,/name="clientScope"/);
  assert.match(form,/<option value="chrome" selected>仅 Chrome 扩展<\/option>/);
  assert.match(form,/仅 macOS \/ Windows 客户端/);
  assert.match(form,/自动同步启用后，资源池变更保存即生效/);
  assert.match(form,/订阅新增线路仍需另行勾选/);
});

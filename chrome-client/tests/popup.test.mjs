import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../popup.js", import.meta.url), "utf8");
const markup = await readFile(new URL("../popup.html", import.meta.url), "utf8");
const base = () => ({
  authenticated: true, connected: true, connectionStatus: "unknown", busy: false, probing: false,
  serverAddress: "https://example.com", name: "测试员工", revision: 7, message: "代理已应用",
  resourcePools: [{ id: "chrome", name: "Chrome", routes: ["a", "b", "c", "d", "e"] }],
  routes: ["a", "b", "c", "d", "e"].map(id => ({ id, name: `线路 ${id}`, scheme: "https" })),
  selectedPoolId: "chrome", selectedRouteId: "a", activeRouteId: "a", latencies: {},
});

async function popup(state = base()) {
  const elements = new Map(), calls = [];
  function element(id = "") {
    const classes = new Set();
    return { id, value: "", hidden: false, disabled: false, textContent: "", children: [], listeners: {}, classes,
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
      replaceChildren() { this.children = []; }, append(child) { this.children.push(child); },
      addEventListener(event, callback) { this.listeners[event] = callback; } };
  }
  for (const [, id] of markup.matchAll(/\bid="([^"]+)"/g)) elements.set(id, element(id));
  const context = vm.createContext({
    chrome: { runtime: { async sendMessage(message) { calls.push(message); return { ok: true, state }; } } },
    document: { activeElement: null, getElementById(id) { assert.ok(elements.has(id), `Unknown popup element: ${id}`); return elements.get(id); }, createElement: () => element() },
    window: { addEventListener() {} }, setInterval() { return 1; }, clearInterval() {},
  });
  vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  return { elements, calls, render(value) { context.render(value); } };
}

test("popup shows selected-pool HTTPS delay results without treating another node's result as current connection health", async () => {
  const state = base();
  state.latencies = { a: { status: "ok", delayMs: 123 }, b: { status: "timeout" }, c: { status: "failed" }, d: { status: "skipped" } };
  state.routes.push({ id: "outside", name: "其他池线路", scheme: "https" });
  const { elements, render } = await popup(state);
  const labels = elements.get("route").children.map(option => option.textContent);
  assert.deepEqual(labels, ["线路 a · HTTPS · 123 ms", "线路 b · HTTPS · 超时", "线路 c · HTTPS · 不可用", "线路 d · HTTPS · 未测试", "线路 e · HTTPS · 未测"]);
  assert.equal(elements.get("headline").textContent, "等待访问验证");
  assert.equal(elements.get("status").classes.has("connected"), false);
  assert.equal(elements.has("excluded"), false);
  render({ ...state, connected: false });
  assert.equal(elements.get("test").disabled, true);
});

test("pool probe progress blocks route changes while keeping disconnect and logout available", async () => {
  const state = { ...base(), busy: true, probing: true, probeProgress: { done: 2, total: 5 } };
  const { elements, render } = await popup(state);
  assert.equal(elements.get("test").textContent, "检测中 2/5");
  for (const id of ["test", "pool", "route", "sync", "connect"]) assert.equal(elements.get(id).disabled, true, id);
  assert.equal(elements.get("disconnect").disabled, false);
  assert.equal(elements.get("disconnect").hidden, false);
  assert.equal(elements.get("logout").disabled, false);
  assert.equal(elements.get("spinner").hidden, false);
  render({ ...state, busy: false, probing: false });
  assert.equal(elements.get("test").textContent, "手动测延迟");
  assert.equal(elements.get("test").disabled, false);
  assert.equal(elements.get("pool").disabled, false);
});

test("manual delay button sends only the test command and preserves current route selection", async () => {
  const state = base(), { elements, calls } = await popup(state);
  await elements.get("test").listeners.click();
  assert.equal(calls.at(-1).type, "test");
  assert.deepEqual(Object.keys(calls.at(-1)), ["type"]);
  assert.equal(elements.get("route").value, "a");
  assert.equal(elements.get("headline").textContent, "等待访问验证");
});

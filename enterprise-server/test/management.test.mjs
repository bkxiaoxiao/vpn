import test from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../lib/db.mjs";
import { vault, hash } from "../lib/security.mjs";
import { ControlService } from "../lib/service.mjs";
import { createControlServer } from "../server.mjs";

const content = (names) => JSON.stringify({ outbounds: names.map((name) => ({ type: "trojan", tag: name, server: name.toLowerCase() + ".example.com", server_port: 443, password: "private-test-password" })) });
async function setup(t) {
  const db = await openStore({ file: ":memory:" }); t.after(() => db.close());
  const v = vault("25".repeat(32));
  const s = new ControlService(db, v, { local: true }, async () => content(["Tokyo", "London", "NewYork"]));
  await s.init();
  const r = await s.addResource({ name: "Test", vendor: "Example", url: "https://example.com/private-subscription" }, "test");
  const p = await s.pool({ name: "旧资源池", sourceIds: [r.id] }, null, "test");
  const employee = (name) => s.employee({ name, openId: "ou_" + name, dept: "产品", enabled: true, poolIds: [p.id] }, null, "test");
  return { db, v, s, r, p, a: await employee("A"), b: await employee("B") };
}
test("pool selects individual nodes, publishes only that subset, preserves legacy pools and hides credentials", async (t) => {
  const { s, db, r, p, a } = await setup(t);
  const before = await s.bootstrap();
  assert.equal(before.pools[0].count, 3);
  assert.equal(before.resources[0].nodeDetails.length, 3);
  assert.ok(!JSON.stringify(before).includes("private-test-password"));
  assert.ok(!JSON.stringify(before).includes("private-subscription"));
  const chosen = before.resources[0].nodeDetails[1];
  const subset = await s.pool({ name: "单节点", nodeSelections: [{ resourceId: r.id, nodeIds: [chosen.id, chosen.id] }] }, null, "test");
  await s.employee({ ...a, poolIds: [subset.id] }, a.id, "test");
  await s.publish({ note: "仅 London" }, "test");
  const assigned = await db.tx((tx) => s.assignedNodes(tx, a.id));
  assert.deepEqual(assigned.nodes.map((n) => n.name), ["London"]);
  const after = await s.bootstrap();
  assert.equal(after.pools.find((x) => x.id === subset.id).count, 1);
  assert.equal(after.pools.find((x) => x.id === p.id).count, 3);
  await assert.rejects(s.pool({ name: "Invalid", nodeSelections: [{ resourceId: r.id, nodeIds: ["fake"] }] }, null, "test"));
  await assert.rejects(s.pool({ name: "Invalid", nodeSelections: [{ resourceId: "fake", nodeIds: [chosen.id] }] }, null, "test"));
});

test("client pool metadata preserves shared membership, filters current grants and uses the published snapshot", async (t) => {
  const { s, db, r, a } = await setup(t);
  const nodes = (await s.bootstrap()).resources[0].nodeDetails;
  const p1 = await s.pool({ name: "亚洲", nodeSelections: [{ resourceId: r.id, nodeIds: [nodes[0].id, nodes[1].id] }] }, null, "test");
  const p2 = await s.pool({ name: "欧美", nodeSelections: [{ resourceId: r.id, nodeIds: [nodes[1].id, nodes[2].id] }] }, null, "test");
  const hidden = await s.addResource({ name: "未授权来源", vendor: "Example", content: content(["PrivateOnly"]) }, "test");
  await s.pool({ name: "未授权资源池", sourceIds: [hidden.id] }, null, "test");
  await s.employee({ ...a, poolIds: [p1.id, p2.id] }, a.id, "test");
  await s.publish({ note: "资源池测试" }, "test");
  const d = await s.createDevice(a.id, { name: "Test Mac", platform: "macOS" }, "test");
  const session = { deviceId: d.deviceId, authMethod: "feishu", feishuAt: Date.now() };
  const policy = await s.clientPolicy(session);
  assert.equal(policy.resourcePools.length, 2);
  assert.deepEqual(policy.resourcePools.map((p) => p.id), [p1.id, p2.id].sort());
  assert.ok(policy.resourcePools.every((p) => p.routes.length === 2));
  const overlap = policy.resourcePools[0].routes.filter((tag) => policy.resourcePools[1].routes.includes(tag));
  assert.equal(overlap.length, 1);
  assert.equal(policy.config.outbounds.filter((o) => o.type !== "selector").length, 3);
  assert.ok(!JSON.stringify(policy).includes("PrivateOnly"));
  await s.pool({ name: "尚未发布的新名称", nodeSelections: [{ resourceId: r.id, nodeIds: [nodes[2].id] }] }, p1.id, "test");
  assert.ok((await s.clientPolicy(session)).resourcePools.some((p) => p.name === "亚洲" && p.routes.length === 2));
  await s.employee({ ...a, poolIds: [p1.id] }, a.id, "test");
  const restricted = await s.clientPolicy(session);
  assert.deepEqual(restricted.resourcePools.map((p) => p.id), [p1.id]);
  assert.equal(restricted.config.outbounds.filter((o) => o.type !== "selector").length, 2);
  await db.tx((tx) => tx.del("pools", p1.id));
  await assert.rejects(s.clientPolicy(session), { status: 403 });
});

test("explicit pool client scope isolates published desktop and Chrome grants independently of pool names", async t => {
  const {s,db,r,p,a}=await setup(t), nodes=(await s.bootstrap()).resources[0].nodeDetails;
  const shared=await s.pool({name:"Chrome",nodeSelections:[{resourceId:r.id,nodeIds:[nodes[0].id]}]},p.id,"test");
  assert.equal(shared.clientScope,"all");
  const browser=await s.pool({name:"任意浏览器池名",clientScope:"chrome",nodeSelections:[{resourceId:r.id,nodeIds:[nodes[1].id]}]},null,"test");
  const desktop=await s.pool({name:"桌面",clientScope:"desktop",nodeSelections:[{resourceId:r.id,nodeIds:[nodes[2].id]}]},null,"test");
  await s.employee({...a,poolIds:[shared.id,browser.id,desktop.id]},a.id,"test");
  await s.publish({note:"按客户端分发"},"test");
  const assigned=type=>db.tx(tx=>s.assignedNodes(tx,a.id,type));
  assert.deepEqual((await assigned("desktop")).nodes.map(n=>n.name).sort(),["NewYork","Tokyo"]);
  assert.deepEqual((await assigned("chrome")).nodes.map(n=>n.name).sort(),["London","Tokyo"]);
  const device=await s.createDevice(a.id,{name:"Mac",platform:"macOS"},"test");
  const native=await s.clientPolicy({deviceId:device.deviceId,authMethod:"feishu",feishuAt:Date.now()});
  assert.deepEqual(native.resourcePools.map(p=>p.id).sort(),[shared.id,desktop.id].sort());
  assert.ok(!JSON.stringify(native).includes("London"));
  await s.employee({...a,poolIds:[desktop.id]},a.id,"test");
  await assert.rejects(assigned("chrome"),{status:403});
  assert.equal((await assigned("desktop")).nodes.length,1);
});

test("scope narrowing gates old snapshots and rollbacks while widening requires a new publication", async t => {
  const {s,db,r,p,a}=await setup(t);
  const original=await s.publish({note:"历史通用池"},"test");
  const scoped=await s.pool({...p,clientScope:"chrome"},p.id,"test");
  await assert.rejects(db.tx(tx=>s.assignedNodes(tx,a.id,"desktop")),{status:403});
  assert.equal((await db.tx(tx=>s.assignedNodes(tx,a.id,"chrome"))).nodes.length,3);
  await s.publish({note:"浏览器专用"},"test");
  await s.publish({note:"回滚不能扩大客户端范围",rollbackId:original.id},"test");
  await assert.rejects(db.tx(tx=>s.assignedNodes(tx,a.id,"desktop")),{status:403});
  await s.publish({note:"再次发布专用"},"test");
  const widened=await s.pool({...scoped,clientScope:"all"},p.id,"test");
  await assert.rejects(db.tx(tx=>s.assignedNodes(tx,a.id,"desktop")),{status:403});
  await s.publish({note:"明确扩大范围"},"test");
  assert.equal((await db.tx(tx=>s.assignedNodes(tx,a.id,"desktop"))).nodes.length,3);
  const preserved=await s.pool({name:"旧版调用不重置范围",sourceIds:[r.id]},p.id,"test");
  assert.equal(preserved.clientScope,widened.clientScope);
  await s.pool({...preserved,clientScope:"chrome"},p.id,"test");
  assert.equal((await s.pool({name:"旧版仍保持Chrome",sourceIds:[r.id]},p.id,"test")).clientScope,"chrome");
  const before=await db.get("pools",p.id);
  for(const clientScope of [null,"invalid",["chrome"],{}]) {
    await assert.rejects(s.pool({...before,clientScope},p.id,"test"));
    assert.deepEqual(await db.get("pools",p.id),before);
  }
  await assert.rejects(db.tx(tx=>s.assignedNodes(tx,a.id,"all")));
});

test("gateway policy exposes one measurable gateway rather than inventing independently testable upstream routes", async (t) => {
  const { s, db, a } = await setup(t);
  const g = await s.addGateway({ name: "Gateway", host: "gateway.example.com" }, "test");
  const device = await s.createDevice(a.id, { name: "Win", platform: "Windows", gatewayId: g.id }, "test");
  const d = await db.get("devices", device.deviceId);
  await db.tx(async (tx) => {
    const gateway = await tx.get("gateways", g.id);
    await tx.put("gateways", g.id, { ...gateway, lastSeen: new Date().toISOString(), desiredDigest: "ready", appliedDigest: "ready", appliedCredentialIds: [d.credentialId] });
    const settings = await tx.get("settings", "main"); await tx.put("settings", "main", { ...settings, deliveryMode: "gateway" });
  });
  await s.publish({ note: "Gateway ready" }, "test");
  const policy = await s.clientPolicy({ deviceId: d.id, authMethod: "feishu", feishuAt: Date.now() });
  assert.equal(policy.resourcePools.length, 1);
  assert.equal(policy.resourcePools[0].id, "gateway");
  assert.deepEqual(policy.resourcePools[0].routes, ["企业计量网关"]);
});
test("subscription refresh cannot expand explicit pool selection; disappeared nodes fail closed", async (t) => {
  const { s, r, p, a, db } = await setup(t);
  const nodeId = (await s.bootstrap()).resources[0].nodeDetails[0].id;
  await s.pool({ name: "明确选择", nodeSelections: [{ resourceId: r.id, nodeIds: [nodeId] }] }, p.id, "test");
  s.fetcher = async () => content(["Tokyo", "London", "NewYork", "Paris"]);
  await s.refreshResource(r.id, "test");
  await s.publish({ note: "刷新后" }, "test");
  assert.deepEqual((await db.tx((tx) => s.assignedNodes(tx, a.id))).nodes.map((n) => n.name), ["Tokyo"]);
  s.fetcher = async () => content(["Paris"]);
  await s.refreshResource(r.id, "test");
  await s.publish({ note: "节点消失" }, "test");
  assert.equal((await s.bootstrap()).pools[0].count, 0);
  await assert.rejects(db.tx((tx) => s.assignedNodes(tx, a.id)), { status: 403 });
});
test("ordered subscription groups and selected node IDs reach the published client list without granting unchecked groups", async t => {
  const {s,db,r,p,a}=await setup(t);
  const second=await s.addResource({name:"Europe",vendor:"Example",content:content(["Paris","Berlin"])},"test");
  const unchecked=await s.addResource({name:"Unchecked",vendor:"Example",content:content(["PrivateOnly"])},"test");
  const view=await s.bootstrap(), firstNodes=view.resources.find(x=>x.id===r.id).nodeDetails, secondNodes=view.resources.find(x=>x.id===second.id).nodeDetails;
  const ordered=await s.pool({name:"Ordered",resourceOrder:[second.id,unchecked.id,r.id],nodeSelections:[
    {resourceId:r.id,nodeIds:[firstNodes[1].id,firstNodes[0].id]},
    {resourceId:second.id,nodeIds:[secondNodes[1].id,secondNodes[0].id]},
  ]},p.id,"test");
  assert.deepEqual(ordered.resourceOrder,[second.id,unchecked.id,r.id]);
  assert.deepEqual(ordered.sourceIds,[second.id,r.id]);
  assert.deepEqual(ordered.nodeSelections.map(x=>x.resourceId),[second.id,r.id]);
  assert.equal((await s.bootstrap()).pools.find(x=>x.id===p.id).count,4);
  await s.publish({note:"ordered groups"},"test");
  const device=await s.createDevice(a.id,{name:"Mac",platform:"macOS"},"test");
  const session={deviceId:device.deviceId,authMethod:"feishu",feishuAt:Date.now()};
  const policy=await s.clientPolicy(session), names=policy.resourcePools[0].routes.map(tag=>tag.split(" · ")[0]);
  assert.deepEqual(names,["🔴 Berlin","🔴 Paris","🔴 London","🔴 Tokyo"]);
  const outbounds=policy.config.outbounds;
  assert.deepEqual(outbounds.filter(o=>o.type!=="selector").map(o=>o.tag),policy.resourcePools[0].routes);
  assert.equal(outbounds[0].default,policy.resourcePools[0].routes[0]);
  assert.ok(!JSON.stringify(policy).includes("PrivateOnly"));
  const original=await db.list("releases");
  await s.pool({...ordered,resourceOrder:[r.id,second.id,unchecked.id]},p.id,"test");
  assert.deepEqual((await s.clientPolicy(session)).resourcePools[0].routes,policy.resourcePools[0].routes);
  assert.deepEqual(await db.list("releases"),original);
  // Upstream reordering changes neither selected membership nor saved node order.
  s.fetcher=async()=>content(["NewYork","Tokyo","London"]);
  await s.refreshResource(r.id,"test");
  await s.publish({note:"new order"},"test");
  assert.deepEqual((await s.clientPolicy(session)).resourcePools[0].routes.map(tag=>tag.split(" · ")[0]),["🔴 London","🔴 Tokyo","🔴 Berlin","🔴 Paris"]);
  await s.publish({note:"rollback order",rollbackId:original[0].id},"test");
  assert.deepEqual((await s.clientPolicy(session)).resourcePools[0].routes,policy.resourcePools[0].routes);
});
test("sorting validates group IDs atomically and legacy subscription order remains compatible", async t => {
  const {s,db,r,p,a}=await setup(t);
  const second=await s.addResource({name:"Second",vendor:"Example",content:content(["Paris"])},"test");
  const before=await db.get("pools",p.id);
  for(const resourceOrder of [[r.id,r.id],["foreign-resource"],null,"invalid"]) {
    await assert.rejects(s.pool({...p,resourceOrder},p.id,"test"));
    assert.deepEqual(await db.get("pools",p.id),before);
  }
  const legacy={id:p.id,name:p.name,desc:"legacy",sourceIds:[second.id,r.id]};
  await db.tx(tx=>tx.put("pools",p.id,legacy));
  await s.publish({note:"legacy order"},"test");
  assert.deepEqual((await db.tx(tx=>s.assignedNodes(tx,a.id))).nodes.map(n=>n.name),["Paris","Tokyo","London","NewYork"]);
  const empty=await s.pool({name:"Order without grants",resourceOrder:[second.id,r.id],nodeSelections:[]},null,"test");
  assert.deepEqual(empty.sourceIds,[]);assert.deepEqual(empty.resourceOrder,[second.id,r.id]);
});
test("batch add is additive, deduplicates employees and pools, supports remove/replace without enabling users", async (t) => {
  const { s, db, a, b, p } = await setup(t);
  const second = await s.pool({ name: "第二资源池", nodeSelections: [] }, null, "test");
  await db.tx((tx) => tx.put("employees", b.id, { ...b, enabled: false }));
  const result = await s.batchEmployees({ employeeIds: [a.id, b.id, a.id], access: "keep", poolMode: "add", poolIds: [second.id, second.id] }, "admin");
  assert.equal(result.updated, 2);
  assert.deepEqual((await db.get("employees", a.id)).poolIds, [p.id, second.id]);
  assert.equal((await db.get("employees", b.id)).enabled, false);
  await s.batchEmployees({ employeeIds: [a.id], poolMode: "remove", poolIds: [p.id] }, "admin");
  assert.deepEqual((await db.get("employees", a.id)).poolIds, [second.id]);
  await s.batchEmployees({ employeeIds: [a.id], poolMode: "replace", poolIds: [] }, "admin");
  assert.deepEqual((await db.get("employees", a.id)).poolIds, []);
  assert.deepEqual((await db.get("employees", b.id)).poolIds, [p.id, second.id]);
});
test("invalid batch is atomic; directory-inactive employees cannot be re-enabled", async (t) => {
  const { s, db, a, b } = await setup(t);
  await db.tx((tx) => tx.put("employees", b.id, { ...b, directoryState: "resigned", enabled: false }));
  for (const body of [
    { employeeIds: [a.id, "missing"], access: "disable", poolIds: [] },
    { employeeIds: [a.id], access: "disable", poolIds: ["missing"] },
    { employeeIds: [a.id, b.id], access: "enable", poolIds: [] },
    { employeeIds: [], access: "enable", poolIds: [] },
  ]) await assert.rejects(s.batchEmployees(body, "admin"));
  assert.equal((await db.get("employees", a.id)).enabled, true);
  assert.equal((await db.get("employees", b.id)).enabled, false);
});
test("batch disable revokes only selected employees' devices and sessions and records exact targets", async (t) => {
  const { s, db, a, b } = await setup(t);
  const d1 = await s.createDevice(a.id, { name: "A PC", platform: "Windows" }, "test");
  const d2 = await s.createDevice(b.id, { name: "B PC", platform: "Windows" }, "test");
  await s.batchEmployees({ employeeIds: [a.id], access: "disable", poolIds: [] }, "admin");
  assert.ok((await db.get("devices", d1.deviceId)).revokedAt);
  assert.equal(await db.get("sessions", hash(d1.token)), null);
  assert.equal((await db.get("devices", d2.deviceId)).revokedAt, null);
  assert.ok(await db.get("sessions", hash(d2.token)));
  const log = (await db.list("audit")).find((x) => x.action === "批量员工授权");
  assert.deepEqual(JSON.parse(log.target).employeeIds, [a.id]);
});
test("bulk API remains admin-only and management script is served as JavaScript", async (t) => {
  const { s, db, a } = await setup(t);
  const config = { local: false, base: "http://127.0.0.1", dataKey: "25".repeat(32) };
  const app = await createControlServer(config, { db });
  const server = app.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  config.base = base;
  const token = await app.auth.issue({ role: "employee", employeeId: a.id });
  const response = await fetch(base + "/api/employees/batch", { method: "POST", headers: { "Content-Type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ employeeIds: [a.id], access: "disable", poolIds: [] }) });
  assert.equal(response.status, 403);
  assert.equal((await db.get("employees", a.id)).enabled, true);
  const script = await fetch(base + "/management.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
});

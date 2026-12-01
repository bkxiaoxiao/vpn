import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createControlServer } from "../server.mjs";
import { CHROME_EXTENSION_ID } from "../lib/browser-control.mjs";
const origin = "chrome-extension://" + CHROME_EXTENSION_ID;
async function fixture(t) {
  const config = { local: true, dbFile: ":memory:", dataKey: "7b".repeat(32), base: "http://127.0.0.1", feishuId: "app", feishuSecret: "test-only", tenant: "tenant" };
  let openId = "ou_A";
  const app = await createControlServer(config, { authFetch: async url => new Response(JSON.stringify(url.includes("/oauth/token") ? { access_token: "test-only" } : { code: 0, data: { open_id: openId, tenant_key: "tenant", name: openId } })) });
  await new Promise(resolve => app.server.listen(0,"127.0.0.1",resolve));
  config.base = "http://127.0.0.1:" + app.server.address().port;
  t.after(async () => { app.server.closeAllConnections(); await new Promise(resolve => app.server.close(resolve)); await app.db.close(); });
  const request = (path, body, token, headers = {}) => fetch(config.base + path, { method: body ? "POST" : "GET", redirect: "manual", headers: { ...(body ? { "content-type":"application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const resource = await app.service.addResource({ name: "upstream", vendor: "test", content: JSON.stringify({ outbounds: [
    { type: "http", tag: "A", server: "edge.example.com", server_port: 8080, password: "upstream-private" },
    { type: "http", tag: "B", server: "other.example.com", server_port: 8080 },
  ] }) }, "test");
  const pool = await app.service.pool({ name: "test pool", sourceIds:[resource.id] }, null, "test");
  const employees = [];
  for (const name of ["A","B"]) employees.push(await app.service.employee({ name, openId: "ou_" + name, dept:"IT", enabled:true, poolIds:[pool.id] }, null,"test"));
  await app.service.publish({ note:"test" },"test");
  async function login(who = "A", installationId = randomUUID(), native = false) {
    openId = "ou_" + who;
    const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
    const prefix = native ? "/api/desktop/auth" : "/api/browser/auth";
    const start = await request(prefix + "/start", { challenge, installationId, deviceName:"test", ...(native ? { platform:"macOS" } : { extensionId:CHROME_EXTENSION_ID }) }, null, native ? {} : { origin });
    assert.equal(start.status,200); const flow = await start.json();
    const first = await request(new URL(flow.authorizationURL).pathname + new URL(flow.authorizationURL).search);
    const state = new URL(first.headers.get("location")).searchParams.get("state"), cookie = first.headers.get("set-cookie").split(";")[0];
    const redirect = await request("/auth/feishu/callback?" + new URLSearchParams({ state, code:"test-only" }), undefined, undefined, { cookie });
    const callback = new URL(redirect.headers.get("location"));
    assert.equal(callback.origin, native ? "null" : "https://" + CHROME_EXTENSION_ID + ".chromiumapp.org");
    const response = await request(prefix + "/exchange", { ticket:callback.searchParams.get("ticket"), transactionId:flow.transactionId, verifier }, null, native ? {} : { origin });
    assert.equal(response.status,200); return response.json();
  }
  async function readyGateway() {
    const result = await app.browser.save({ host:"proxy.example.com", port:443, enabled:true },"test");
    await ack(); return result;
  }
  async function ack() { const s = await app.browser.snapshot(); await app.browser.heartbeat({ ready:true,digest:s.digest,appliedLeases:s.clients.map(c=>({id:c.id,version:c.version})) }); return s; }
  return { ...app, config, request, login, readyGateway, ack, employees, pool, resource };
}
test("Chrome OAuth uses fixed allowlisted callback, PKCE and browser-only device sessions", async t => {
  const a = await fixture(t), login = await a.login();
  const d = await a.db.get("devices",login.deviceId); assert.equal(d.platform,"Chrome"); assert.equal(d.clientType,"chrome");
  const policy = await a.request("/api/browser/policy",undefined,login.token,{origin}); assert.equal(policy.status,200);
  const text = await policy.text(); assert.ok(!text.includes("upstream-private") && !text.includes('"outbound"') && !text.includes('"password"'));
  assert.equal((await a.request("/api/client/policy",undefined,login.token)).status,403);
  const native = await a.login("B",randomUUID(),true);
  assert.equal((await a.request("/api/client/policy",undefined,native.token)).status,200);
  assert.equal((await a.request("/api/browser/policy",undefined,native.token)).status,403);
  assert.equal((await a.request("/api/browser/session/renew",{})).status,401);
});
test("Chrome CORS is explicit per extension/API and cannot open administrator or legacy client endpoints", async t => {
  const a = await fixture(t);
  const options = await fetch(a.config.base + "/api/browser/auth/start",{method:"OPTIONS",headers:{origin,"access-control-request-headers":"authorization,content-type"}});
  assert.equal(options.status,204); assert.equal(options.headers.get("access-control-allow-origin"),origin);
  const bad = await fetch(a.config.base + "/api/browser/auth/start",{method:"OPTIONS",headers:{origin:"chrome-extension://" + "a".repeat(32)}});
  assert.equal(bad.status,403); assert.equal(bad.headers.get("access-control-allow-origin"),null);
  assert.equal((await a.request("/api/settings",{},null,{origin})).status,403);
  assert.equal((await a.request("/api/browser-gateway/config",{},null,{origin})).status,403);
  assert.equal((await a.request("/api/browser/auth/start",{challenge:"a".repeat(43),installationId:randomUUID(),deviceName:"test",extensionId:"a".repeat(32)},null,{origin})).status,403);
});
test("browser proxy leases are independent, acknowledged per selection and keep upstream secrets gateway-only", async t => {
  const a = await fixture(t), gateway = await a.readyGateway(), one = await a.login(), two = await a.login("B");
  const p = await (await a.request("/api/browser/policy",undefined,one.token)).json();
  const first = await (await a.request("/api/browser/connect",{routeId:p.routes[0].id},one.token)).json();
  const second = await (await a.request("/api/browser/connect",{routeId:p.routes[1].id},two.token)).json();
  assert.equal(first.connection.ready,false); assert.notEqual(first.proxy.username,second.proxy.username);
  const snapshot = await a.ack();
  assert.equal(snapshot.clients.length,2); assert.equal(snapshot.nodes.length,2);
  assert.equal(snapshot.clients.find(c=>c.id===first.connection.leaseId).passwordHash,createHash("sha256").update(first.proxy.password).digest("hex"));
  assert.ok(!JSON.stringify(snapshot).includes(first.proxy.password));
  assert.ok(JSON.stringify(snapshot).includes("upstream-private"));
  const selected = await (await a.request("/api/browser/select",{routeId:p.routes[1].id},one.token)).json();
  assert.equal(selected.connection.ready,false);
  const after = await a.ack();
  assert.deepEqual(after.clients.find(c=>c.id===second.connection.leaseId),snapshot.clients.find(c=>c.id===second.connection.leaseId));
  assert.equal((await (await a.request("/api/browser/policy",undefined,one.token)).json()).connection.ready,true);
  assert.equal((await a.request("/api/browser/connect",{routeId:"not-authorized"},one.token)).status,409);
  assert.equal((await a.request("/api/browser-gateway/snapshot",undefined,one.token)).status,401);
  assert.equal((await a.request("/api/browser-gateway/snapshot",undefined,gateway.token)).status,200);
  await a.request("/api/browser/logout",{},one.token);
  assert.equal((await a.browser.snapshot()).clients.length,1);
  assert.equal((await a.request("/api/browser/session/renew",{},one.token)).status,401);
});
test("renewal extends only active leases; grant/device revocation and provider rotation remove gateway access", async t => {
  const a = await fixture(t); await a.readyGateway(); const login = await a.login();
  const p = await (await a.request("/api/browser/policy",undefined,login.token)).json();
  await a.request("/api/browser/connect",{routeId:p.routes[0].id},login.token);
  const lease = (await a.db.list("browserLeases"))[0];
  await a.db.tx(t=>t.put("browserLeases",lease.id,{...lease,expires:Date.now()+1000}));
  assert.equal((await a.request("/api/browser/session/renew",{},login.token)).status,200);
  assert.ok((await a.db.get("browserLeases",lease.id)).expires > Date.now()+80000);
  await a.service.employee({...a.employees[0],poolIds:[]},a.employees[0].id,"test");
  assert.equal((await a.request("/api/browser/policy",undefined,login.token)).status,409);
  assert.equal((await a.request("/api/browser/session/renew",{},login.token)).status,200);
  assert.equal((await a.browser.snapshot()).clients.length,0);
  assert.equal((await a.db.list("browserLeases")).length,0);
  await a.service.revokeDevice(login.deviceId,"test");
  assert.equal((await a.request("/api/browser/session/renew",{},login.token)).status,401);
});
test("gateway is required and rotation is isolated from native clients and all legacy records", async t => {
  const a = await fixture(t), login = await a.login(), native = await a.login("B",randomUUID(),true);
  const p = await (await a.request("/api/browser/policy",undefined,login.token)).json();
  assert.equal((await a.request("/api/browser/connect",{routeId:p.routes[0].id},login.token)).status,503);
  const first = await a.readyGateway();
  const records = await a.db.list("releases"); const settings = await a.db.get("settings","main");
  const next = await a.browser.save({host:"proxy.example.com",port:443,enabled:true,rotateToken:true},"test");
  assert.notEqual(first.token,next.token);
  assert.equal((await a.request("/api/browser-gateway/snapshot",undefined,first.token)).status,401);
  assert.equal((await a.request("/api/client/policy",undefined,native.token)).status,200);
  assert.deepEqual(await a.db.list("releases"),records); assert.deepEqual(await a.db.get("settings","main"),settings);
  const bootstrap = await (await a.request("/api/bootstrap")).json();
  assert.ok(!JSON.stringify(bootstrap).includes(next.token)); assert.ok(!JSON.stringify(bootstrap).includes('"tokenHash"'));
});
test("direct Chrome policy lists only compatible granted routes and returns credentials only on selected connection", async t=>{
  const a=await fixture(t), login=await a.login();
  const extra=await a.service.addResource({name:"mixed",vendor:"test",content:JSON.stringify({outbounds:[
    {type:"socks",tag:"anonymous",server:"anon.example.com",server_port:1080},
    {type:"socks",tag:"credentialed",server:"credentialed.example.com",server_port:1080,username:"user",password:"secret"},
    {type:"http",tag:"HTTPS",server:"https.example.com",server_port:443,tls:{enabled:true}},
    {type:"vless",tag:"VLESS",server:"vless.example.com",server_port:443,uuid:"11111111-1111-1111-1111-111111111111"},
    {type:"http",tag:"custom-SNI",server:"sni.example.com",server_port:443,tls:{enabled:true,server_name:"other.example.com"}}
  ]})},"test");
  await a.service.pool({...a.pool,sourceIds:[a.resource.id,extra.id]},a.pool.id,"test");await a.service.publish({note:"mixed"},"test");
  const p=await(await a.request("/api/browser/direct/policy",undefined,login.token,{origin})).json();
  assert.equal(p.mode,"direct");assert.equal(p.routes.length,4);assert.equal(p.excludedRoutes.length,3);assert.equal(p.connection.enabled,false);
  assert.ok(!JSON.stringify(p).includes("upstream-private")&&!JSON.stringify(p).includes('"password"'));
  const selected=p.routes.find(n=>n.name==="🔴 A");
  const response=await a.request("/api/browser/direct/connect",{routeId:selected.id},login.token,{origin});assert.equal(response.status,200);
  const c=await response.json();assert.equal(c.proxy.scheme,"http");assert.equal(c.proxy.password,"upstream-private");assert.equal(c.connection.ready,true);assert.equal(c.proxy.fingerprint,c.connection.fingerprint);
  assert.equal((await a.db.list("browserLeases")).length,0);
  assert.equal((await a.request("/api/browser/direct/select",{routeId:"not-granted"},login.token)).status,409);
  const socks=p.routes.find(n=>n.name==="🔴 anonymous");const switched=await(await a.request("/api/browser/direct/select",{routeId:socks.id},login.token)).json();
  assert.equal(switched.proxy.scheme,"socks5");assert.equal(switched.proxy.username,undefined);assert.equal(switched.proxy.password,undefined);
  assert.equal((await a.request("/api/browser/direct/disconnect",{},login.token)).status,200);
  assert.equal((await(await a.request("/api/browser/direct/policy",undefined,login.token)).json()).connection.enabled,false);
});
test("quota labels update without changing Chrome route IDs, credentials or the active connection",async t=>{
  const a=await fixture(t),login=await a.login();
  const initial=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  const connected=await(await a.request("/api/browser/direct/connect",{routeId:initial.routes[0].id},login.token)).json();
  const binding=await a.db.list("browserDirectConnections"),resource=await a.db.get("resources",a.resource.id);
  await a.db.tx(tx=>tx.put("resources",resource.id,{...resource,subscriptionInfo:{available:true,remainingBytes:100,expiresAt:null,unlimited:false}}));
  const next=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  assert.ok(initial.routes.every(n=>n.name.startsWith("🔴 ")));
  assert.ok(next.routes.every(n=>n.name.startsWith("🟢 ")));
  assert.deepEqual(next.routes.map(n=>n.id),initial.routes.map(n=>n.id));
  assert.equal(next.connection.fingerprint,connected.connection.fingerprint);assert.equal(next.connection.ready,true);
  assert.deepEqual(await a.db.list("browserDirectConnections"),binding);
  assert.ok(!JSON.stringify(next).includes("upstream-private"));
});
test("direct bindings renew, reflect changed credentials and disappear on route removal without changing desktop access",async t=>{
  const a=await fixture(t), login=await a.login(), native=await a.login("B",randomUUID(),true);
  let p=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  const connected=await(await a.request("/api/browser/direct/connect",{routeId:p.routes[0].id},login.token)).json();
  const binding=(await a.db.list("browserDirectConnections"))[0];
  await a.db.tx(t=>t.put("browserDirectConnections",binding.id,{...binding,expires:Date.now()+1000}));
  assert.equal((await a.request("/api/browser/session/renew",{},login.token)).status,200);
  assert.ok((await a.db.get("browserDirectConnections",binding.id)).expires>Date.now()+80000);
  const release=(await a.db.list("releases"))[0];const snapshot=a.service.vault.open(release.encrypted);
  snapshot[0].nodes[0].outbound.password="updated-private";
  // Isolated fixture simulates an effective credential update with a stable ID.
  await a.db.tx(t=>t.put("releases",release.id,{...release,encrypted:a.service.vault.seal(snapshot)}));
  p=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  assert.notEqual(p.connection.fingerprint,connected.proxy.fingerprint);assert.ok(!JSON.stringify(p).includes("updated-private"));
  const updated=await(await a.request("/api/browser/direct/connect",{routeId:binding.routeId},login.token)).json();assert.equal(updated.proxy.password,"updated-private");
  await a.service.employee({...a.employees[0],poolIds:[]},a.employees[0].id,"test");
  assert.equal((await a.request("/api/browser/direct/policy",undefined,login.token)).status,409);
  assert.equal((await a.request("/api/browser/session/renew",{},login.token)).status,200);
  assert.equal((await a.request("/api/client/policy",undefined,native.token)).status,200);
  await a.request("/api/browser/logout",{},login.token);assert.equal((await a.db.list("browserDirectConnections")).length,0);
});

test("Chrome-only pool never reaches native policy and desktop-only pool cannot be selected by Chrome",async t=>{
  const a=await fixture(t), browser=await a.login(), native=await a.login("B",randomUUID(),true);
  const only=async(name,scope,host)=>{
    const resource=await a.service.addResource({name,vendor:"test",content:JSON.stringify({outbounds:[{type:"http",tag:name,server:host,server_port:8080,password:name+"-secret"}]})},"test");
    return a.service.pool({name,clientScope:scope,sourceIds:[resource.id]},null,"test");
  };
  const chromePool=await only("BrowserOnly","chrome","browser-only.example.com"), desktopPool=await only("DesktopOnly","desktop","desktop-only.example.com");
  for(const employee of a.employees) await a.service.employee({...employee,poolIds:[a.pool.id,chromePool.id,desktopPool.id]},employee.id,"test");
  await a.service.publish({note:"Client scopes"},"test");
  const cp=await(await a.request("/api/browser/direct/policy",undefined,browser.token)).json();
  assert.deepEqual(cp.resourcePools.map(p=>p.id).sort(),[a.pool.id,chromePool.id].sort());
  assert.deepEqual(cp.routes.map(n=>n.name).sort(),["🔴 A","🔴 B","🔴 BrowserOnly"]);
  assert.ok(!JSON.stringify(cp).includes("DesktopOnly"));
  const np=await(await a.request("/api/client/policy",undefined,native.token)).json();
  assert.deepEqual(np.resourcePools.map(p=>p.id).sort(),[a.pool.id,desktopPool.id].sort());
  assert.ok(!JSON.stringify(np).includes("BrowserOnly"));
  assert.ok(!JSON.stringify(np).includes("browser-only.example.com"));
  const forbidden=(await a.service.bootstrap()).resources.find(r=>r.name==="DesktopOnly").nodeDetails[0].id;
  assert.equal((await a.request("/api/browser/direct/connect",{routeId:forbidden},browser.token)).status,409);
  const allowed=cp.routes.find(r=>r.name==="🔴 BrowserOnly");
  assert.equal((await a.request("/api/browser/direct/connect",{routeId:allowed.id},browser.token)).status,200);
});

test("direct pool probes return compatible published proxy configs without changing the active binding or grants",async t=>{
  const a=await fixture(t), login=await a.login();
  const mixed=await a.service.addResource({name:"probe mixed",vendor:"test",content:JSON.stringify({outbounds:[
    {type:"socks",tag:"ProbeSOCKS",server:"probe.example.com",server_port:1080},
    {type:"socks",tag:"SecretSOCKS",server:"private.example.com",server_port:1080,username:"user",password:"incompatible-secret"},
    {type:"vless",tag:"PrivateVLESS",server:"vless.example.com",server_port:443,uuid:"11111111-1111-1111-1111-111111111111"},
  ]})},"test");
  await a.service.pool({...a.pool,sourceIds:[a.resource.id,mixed.id]},a.pool.id,"test");
  await a.service.publish({note:"probe pool"},"test");
  const policy=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  const connected=await(await a.request("/api/browser/direct/connect",{routeId:policy.routes.find(n=>n.name==="🔴 A").id},login.token)).json();
  const kinds=["browserDirectConnections","browserLeases","employees","pools","releases","devices","sessions"];
  const before=await Promise.all(kinds.map(kind=>a.db.list(kind)));
  const started=Date.now(), response=await a.request("/api/browser/direct/probes",{poolId:a.pool.id},login.token,{origin});
  assert.equal(response.status,200);
  assert.equal(response.headers.get("access-control-allow-origin"),origin);
  const probes=await response.json();
  assert.equal(probes.mode,"direct"); assert.equal(probes.authentication,"feishu");
  assert.equal(probes.deviceId,login.deviceId); assert.equal(probes.revision,policy.revision); assert.equal(probes.poolId,a.pool.id);
  assert.deepEqual(probes.proxies.map(p=>p.routeId),policy.resourcePools.find(p=>p.id===a.pool.id).routes);
  assert.equal(probes.proxies.length,3);
  const active=probes.proxies.find(p=>p.routeId===connected.connection.routeId);
  assert.equal(active.proxy.password,"upstream-private"); assert.equal(active.proxy.fingerprint,connected.proxy.fingerprint);
  assert.ok(probes.proxies.every(p=>p.proxy.expiresAt===probes.expiresAt));
  assert.ok(Date.parse(probes.expiresAt)>=started+119000 && Date.parse(probes.expiresAt)<=Date.now()+120000);
  assert.ok(!JSON.stringify(probes).includes("incompatible-secret"));
  assert.ok(!JSON.stringify(probes).includes("PrivateVLESS"));
  assert.deepEqual(await Promise.all(kinds.map(kind=>a.db.list(kind))),before);
  const options=await fetch(a.config.base+"/api/browser/direct/probes",{method:"OPTIONS",headers:{origin,"access-control-request-headers":"authorization,content-type"}});
  assert.equal(options.status,204); assert.equal(options.headers.get("access-control-allow-origin"),origin);
});

test("pool probes require an existing own direct connection and reject foreign, unpublished and desktop-only pools",async t=>{
  const a=await fixture(t), login=await a.login(), native=await a.login("B",randomUUID(),true);
  const probes=poolId=>a.request("/api/browser/direct/probes",{poolId},login.token,{origin});
  assert.equal((await probes(a.pool.id)).status,409);
  assert.equal((await a.request("/api/browser/direct/probes",{poolId:a.pool.id})).status,401);
  assert.equal((await a.request("/api/browser/direct/probes",{poolId:a.pool.id},native.token)).status,403);
  const foreign=await a.service.pool({name:"Other employee pool",clientScope:"chrome",sourceIds:[a.resource.id]},null,"test");
  const desktop=await a.service.pool({name:"Native only",clientScope:"desktop",sourceIds:[a.resource.id]},null,"test");
  await a.service.employee({...a.employees[0],poolIds:[a.pool.id,desktop.id]},a.employees[0].id,"test");
  await a.service.publish({note:"probe boundaries"},"test");
  const policy=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  await a.request("/api/browser/direct/connect",{routeId:policy.routes[0].id},login.token);
  const unpublished=await a.service.pool({name:"Not yet published",clientScope:"chrome",sourceIds:[a.resource.id]},null,"test");
  await a.service.employee({...a.employees[0],poolIds:[a.pool.id,desktop.id,unpublished.id]},a.employees[0].id,"test");
  const before=await a.db.list("browserDirectConnections");
  for(const poolId of [foreign.id,desktop.id,unpublished.id,"unknown"]) assert.equal((await probes(poolId)).status,409);
  for(const poolId of [null,{},""]) assert.equal((await probes(poolId)).status,400);
  assert.deepEqual(await a.db.list("browserDirectConnections"),before);
  assert.equal((await probes(a.pool.id)).status,200);
  await a.request("/api/browser/direct/disconnect",{},login.token);
  assert.equal((await probes(a.pool.id)).status,409);
});

test("probe eligibility rechecks binding expiry, current credentials, grants, scope and device revocation",async t=>{
  const a=await fixture(t), login=await a.login();
  const policy=await(await a.request("/api/browser/direct/policy",undefined,login.token)).json();
  const connect=()=>a.request("/api/browser/direct/connect",{routeId:policy.routes[0].id},login.token);
  const probes=()=>a.request("/api/browser/direct/probes",{poolId:a.pool.id},login.token);
  await connect();
  const original=(await a.db.list("browserDirectConnections"))[0];
  for(const changed of [{...original,expires:Date.now()-1},{...original,fingerprint:"obsolete"},{...original,deviceId:"foreign-device"}]) {
    await a.db.tx(t=>t.put("browserDirectConnections",original.id,changed));
    assert.equal((await probes()).status,409);
    assert.deepEqual(await a.db.get("browserDirectConnections",original.id),changed);
  }
  await connect();
  await a.service.employee({...a.employees[0],poolIds:[]},a.employees[0].id,"test");
  assert.equal((await probes()).status,409);
  await a.service.employee(a.employees[0],a.employees[0].id,"test");
  await a.service.pool({...a.pool,clientScope:"desktop"},a.pool.id,"test");
  assert.equal((await probes()).status,409);
  await a.service.pool({...a.pool,clientScope:"all"},a.pool.id,"test");
  const session=(await a.db.list("sessions")).find(s=>s.deviceId===login.deviceId);
  const expires=Date.now()+10000;
  await a.db.tx(t=>t.put("sessions",session.id,{...session,expires}));
  const bounded=await(await probes()).json();
  assert.equal(Date.parse(bounded.expiresAt),expires);
  assert.ok(bounded.proxies.every(p=>Date.parse(p.proxy.expiresAt)===expires));
  await a.service.revokeDevice(login.deviceId,"test");
  assert.equal((await probes()).status,401);
});

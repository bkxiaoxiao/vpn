import test from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../lib/db.mjs";
import { vault } from "../lib/security.mjs";
import { ControlService } from "../lib/service.mjs";
import { reconcileNodes } from "../lib/subscription-identity.mjs";
import { parseNodes } from "../lib/subscriptions.mjs";
import { NodeCountries, ipCountry, countryFlag } from "../lib/node-countries.mjs";

const raw=(names,port=443,password="synthetic")=>JSON.stringify({outbounds:names.map(tag=>({type:"trojan",tag,server:"8.8.8.8",server_port:port,password,tls:{enabled:true}}))});
async function fixture(t,auto=true){
 const db=await openStore({file:":memory:"});t.after(()=>db.close());const v=vault("92".repeat(32));let content=raw(["A","B"]);
 const s=new ControlService(db,v,{local:true},async()=>content);await s.init();
 const r=await s.addResource({name:"R",vendor:"Test",url:"https://example.com/sub"},"test");
 const nodes=(await s.bootstrap()).resources[0].nodeDetails;
 const p=await s.pool({name:"Selected",nodeSelections:[{resourceId:r.id,nodeIds:[nodes[0].id]}]},null,"test");
 const e=await s.employee({name:"E",dept:"D",openId:"ou_t",enabled:true,poolIds:[p.id]},null,"test");
 const d=await s.createDevice(e.id,{name:"Test",platform:"macOS"},"test");
 await s.publish({note:"initial"},"test");
 if(auto)await db.tx(async tx=>{const settings=await tx.get("settings","main");await tx.put("settings","main",{...settings,autoSync:true});await s.autoDelivery(tx,"test");});
 const policy=()=>s.clientPolicy({deviceId:d.deviceId,authMethod:"feishu",feishuAt:Date.now()},{stableRouteIds:true});
 return {db,v,s,r,p,e,d,nodes,policy,source:x=>content=x};
}
test("automatic refresh updates selected credentials without adding unchecked/new routes or requiring a publish",async t=>{
 const a=await fixture(t),before=await a.policy();a.source(raw(["A","B","NEW"],22072,"rotated"));await a.s.refreshResource(a.r.id,"test");
 const next=await a.policy();assert.equal(next.revision,before.revision+1);assert.deepEqual(next.resourcePools[0].routes,before.resourcePools[0].routes);
 assert.equal(next.config.outbounds[1].server_port,22072);assert.equal(next.config.outbounds[1].password,"rotated");assert.equal(next.config.outbounds.length,2);
 assert.deepEqual((await a.db.get("pools",a.p.id)).nodeSelections,a.p.nodeSelections);
 const count=(await a.db.list("releases")).length;await a.s.refreshResource(a.r.id,"test");assert.equal((await a.db.list("releases")).length,count);
});
test("saving a resource pool auto-delivers its explicit selection and ordering with unchanged employee grants",async t=>{
 const a=await fixture(t),employee=await a.db.get("employees",a.e.id);await a.s.pool({...a.p,nodeSelections:[{resourceId:a.r.id,nodeIds:[a.nodes[1].id,a.nodes[0].id]}]},a.p.id,"test");
 const next=await a.policy();assert.deepEqual(next.routeMetadata.map(n=>n.name),["B","A"]);assert.deepEqual(await a.db.get("employees",a.e.id),employee);
});
test("manual mode and rollback remain explicit; rollback pauses automatic delivery",async t=>{
 const a=await fixture(t,false),before=await a.policy(),release=(await a.db.list("releases"))[0];a.source(raw(["A","B"],8443,"rotated"));await a.s.refreshResource(a.r.id,"test");assert.equal((await a.policy()).config.outbounds[1].server_port,443);
 await a.db.tx(async tx=>{const s=await tx.get("settings","main");await tx.put("settings","main",{...s,autoSync:true});await a.s.autoDelivery(tx,"test");});assert.equal((await a.policy()).config.outbounds[1].server_port,8443);
 await a.s.publish({note:"rollback",rollbackId:release.id},"test");assert.equal((await a.db.get("settings","main")).autoSync,false);assert.equal((await a.policy()).config.outbounds[1].server_port,443);
 a.source(raw(["A","B"],9443));await a.s.refreshResource(a.r.id,"test");assert.equal((await a.policy()).config.outbounds[1].server_port,443);assert.ok((await a.policy()).revision>before.revision);
});
test("failed/ambiguous refreshes cannot silently widen selections; provider JMS port rotations keep identity",async t=>{
 const old=parseNodes(raw(["JMS-1234567@host:443"])).nodes,next=parseNodes(raw(["JMS-1234567@host:22072"],22072)).nodes;
 assert.equal(reconcileNodes(old,next)[0].id,old[0].id);
 const duplicate=parseNodes(raw(["A","A"],8443)).nodes; // parser deduplicates identical provider records
 assert.equal(duplicate.length,1);
 const ambiguous=port=>parseNodes(JSON.stringify({outbounds:["a.example.com","b.example.com"].map(server=>({type:"trojan",tag:"Same label",server,server_port:port,password:"test"}))})).nodes;
 const ambiguousOld=ambiguous(443),ambiguousNew=reconcileNodes(ambiguousOld,ambiguous(8443));
 assert.ok(ambiguousNew.every(n=>!ambiguousOld.some(old=>old.id===n.id)));
 const a=await fixture(t),before=await a.policy();a.s.fetcher=async()=>{throw new Error("unavailable");};await assert.rejects(a.s.refreshResource(a.r.id,"test"));assert.equal((await a.policy()).revision,before.revision);assert.deepEqual((await a.policy()).resourcePools,before.resourcePools);
});
test("overlapping refresh jobs are skipped and release their lease after completion",async t=>{
 const a=await fixture(t);let release;const gate=new Promise(resolve=>release=resolve);let started;const entered=new Promise(resolve=>started=resolve);
 a.s.fetcher=async()=>{started();await gate;return raw(["A","B"]);};
 const running=a.s.refreshAll("job");await entered;
 assert.equal((await a.s.refreshAll("second"))[0].skipped,true);release();await running;
 const job=await a.db.get("jobs","subscription-refresh");assert.equal(job.leaseUntil,0);assert.ok(job.lastCompleted);
});
test("country lookup uses public resolved IPs, caches shared hosts and never guesses from provider labels",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());let calls=0;
 const geo=new NodeCountries(db,{resolve:async()=>{calls++;return[{address:"8.8.8.8"}]},locate:ip=>ip==="8.8.8.8"?"US":null});
 const nodes=[{id:"a",name:"JP",server:"host.example.com"},{id:"b",server:"host.example.com"}];await geo.refresh(nodes);await geo.refresh(nodes);assert.equal(calls,1);
 assert.equal(await db.tx(async t=>(await geo.countries(t,nodes)).get("a")),"US");
 const mixed=new NodeCountries(db,{resolve:async()=>[{address:"8.8.8.8"},{address:"1.1.1.1"}],locate:ip=>ip==="8.8.8.8"?"US":"AU"});await mixed.refresh(nodes,{force:true});assert.equal(await db.tx(async t=>(await mixed.countries(t,nodes)).get("a")),"US");
 assert.deepEqual((await db.list("nodeCountries"))[0].ipCountries,[{ip:"8.8.8.8",countryCode:"US"},{ip:"1.1.1.1",countryCode:"AU"}]);
 assert.equal(ipCountry("127.0.0.1"),null);assert.equal(ipCountry("8.8.8.8"),"US");assert.equal(countryFlag("US"),"🇺🇸");
});
test("stable route presentation separates quota/country changes from runtime identifiers and keeps legacy tags",async t=>{
 const a=await fixture(t),before=await a.policy();const resource=await a.db.get("resources",a.r.id);
 await a.db.tx(tx=>tx.put("resources",resource.id,{...resource,subscriptionInfo:{available:true,remainingBytes:100,expiresAt:null}}));
 const next=await a.policy();assert.deepEqual(next.config,before.config);assert.equal(next.routeMetadata[0].quotaAvailable,true);assert.equal(next.routeMetadata[0].countryCode,"US");assert.equal(next.routeMetadata[0].name,"A");
 const legacy=await a.s.clientPolicy({deviceId:a.d.deviceId,authMethod:"feishu",feishuAt:Date.now()});assert.ok(legacy.config.outbounds[1].tag.startsWith("🟢 "));
});

import test from "node:test";
import assert from "node:assert/strict";
import { hasAvailableQuota } from "../lib/client-route-names.mjs";
import { openStore } from "../lib/db.mjs";
import { vault } from "../lib/security.mjs";
import { ControlService } from "../lib/service.mjs";
import { parseJmsCounter, parseJmsUrl } from "../lib/jms-usage.mjs";
import { parseSubscriptionInfo } from "../lib/subscription-info.mjs";

const content = names => JSON.stringify({ outbounds: names.map(tag => ({ type:"trojan", tag, server:"edge.example.com", server_port:443, password:"synthetic-node-secret", tls:{enabled:true} })) });
const query = id => `https://justmysocks6.net/members/getbwcounter.php?service=${id}&id=11111111-2222-3333-4444-555555555555`;
async function fixture(t) {
  const db=await openStore({file:":memory:"});t.after(()=>db.close());const v=vault("87".repeat(32));
  const balances=new Map([["1234567",900],["2345678",0]]);let queries=0;
  const s=new ControlService(db,v,{local:true},async()=>({content:content(["Ordinary", "JMS-1234567@A", "JMS-1234567@B", "JMS-2345678@C", "JMS-3456789@D"]),subscriptionInfo:parseSubscriptionInfo("upload=0; download=50; total=200; expire=0")}),async url=>{queries++;const remaining=balances.get(parseJmsUrl(url).serviceId);return parseJmsCounter({monthly_bw_limit_b:1000,bw_counter_b:1000-remaining,bw_reset_day_of_month:10});});
  await s.init();const r=await s.addResource({name:"Mixed",vendor:"Test",url:"https://source.example.com/private"},"test");
  const manual=await s.addResource({name:"Manual",vendor:"Test",content:content(["Manual"])},"test");
  const p=await s.pool({name:"Pool",sourceIds:[r.id,manual.id]},null,"test");
  const e=await s.employee({name:"Employee",openId:"ou_test",dept:"Test",enabled:true,poolIds:[p.id]},null,"test");
  const d=await s.createDevice(e.id,{name:"Mac",platform:"macOS"},"test");
  await s.publish({note:"fixture"},"test");
  const policy=()=>s.clientPolicy({deviceId:d.deviceId,authMethod:"feishu",feishuAt:Date.now()});
  const names=async()=>(await policy()).config.outbounds.filter(o=>o.type!=="selector").map(o=>o.tag.split(" · ")[0]);
  return {db,v,s,r,manual,p,e,policy,names,balances,queries:()=>queries};
}
test("quota markers distinguish remaining, exhausted, unavailable, unlimited, expired and failed metadata",()=>{
  assert.equal(hasAvailableQuota({available:true,remainingBytes:1}),true);
  for(const info of [undefined,{}, {available:false,remainingBytes:1},{available:true,remainingBytes:0},{available:true,remainingBytes:null},{available:true,remainingBytes:-1},{available:true,remainingBytes:"1"}])assert.equal(hasAvailableQuota(info),false);
  assert.equal(hasAvailableQuota(parseSubscriptionInfo("total=0")),true);
  assert.equal(hasAvailableQuota(parseJmsCounter({monthly_bw_limit_b:0,bw_counter_b:0,bw_reset_day_of_month:10})),false);
  assert.equal(hasAvailableQuota({available:true,remainingBytes:1,expiresAt:"2000-01-01T00:00:00Z"}),false);
  assert.equal(hasAvailableQuota({available:true,remainingBytes:1,expiresAt:"invalid"}),false);
  assert.equal(hasAvailableQuota({available:true,remainingBytes:1},true),false);
});
test("native clients receive matching colored selector and pool tags without republishing or changing grants",async t=>{
  const {db,s,r,policy,names,queries}=await fixture(t);
  await s.jmsUsage.save({url:query("1234567")},"test");await s.jmsUsage.save({url:query("2345678")},"test");
  const freeze=async()=>Promise.all(["resources","pools","employees","releases"].map(k=>db.list(k)));
  const before=await freeze(),count=queries(),p=await policy();
  assert.deepEqual(await names(),["🟢 Ordinary","🟢 JMS-1234567@A","🟢 JMS-1234567@B","🔴 JMS-2345678@C","🔴 JMS-3456789@D","🔴 Manual"]);
  assert.deepEqual(p.config.outbounds[0].outbounds,p.resourcePools[0].routes);
  assert.deepEqual(p.config.outbounds.slice(1).map(o=>o.tag),p.resourcePools[0].routes);
  assert.equal(p.config.outbounds[0].default,p.resourcePools[0].routes[0]);assert.equal(p.revision,1);
  assert.equal(p.config.outbounds[1].password,"synthetic-node-secret");
  assert.ok(!JSON.stringify(p).includes("justmysocks6.net")&&!JSON.stringify(p).includes("source.example.com/private"));
  assert.deepEqual(await freeze(),before);assert.equal(queries(),count);
  await db.tx(async tx=>{const source=await tx.get("resources",r.id);await tx.put("resources",r.id,{...source,infoErrorAt:new Date().toISOString()});});
  assert.deepEqual((await names()).slice(0,3),["🔴 Ordinary","🟢 JMS-1234567@A","🟢 JMS-1234567@B"]);
});
test("JMS query failure overrides cached positive balance and recovery changes only the delivered names",async t=>{
  const {db,s,names,policy,balances}=await fixture(t);await s.jmsUsage.save({url:query("1234567")},"test");
  const good=await policy(),fetcher=s.jmsFetcher;s.jmsFetcher=async()=>{throw new Error("unavailable");};
  await assert.rejects(s.jmsUsage.refresh("1234567","test"));assert.equal((await names())[1],"🔴 JMS-1234567@A");
  s.jmsFetcher=fetcher;await s.jmsUsage.refresh("1234567","test");assert.equal((await names())[1],"🟢 JMS-1234567@A");
  balances.set("1234567",0);await s.jmsUsage.refresh("1234567","test");assert.equal((await names())[1],"🔴 JMS-1234567@A");
  assert.equal((await policy()).revision,good.revision);assert.equal((await db.list("releases")).length,1);
});
test("renamed JMS nodes retain their published account and legacy releases remain compatible",async t=>{
  const {db,v,s,r,names}=await fixture(t);await s.jmsUsage.save({url:query("1234567")},"test");
  const node=(await s.bootstrap()).resources.find(x=>x.id===r.id).nodeDetails.find(n=>n.name==="JMS-1234567@A");
  await s.resourceManager.node(r.id,node.id,{name:"Renamed"},"test");await s.publish({note:"rename"},"test");
  assert.ok((await names()).includes("🟢 Renamed"));
  const release=(await db.list("releases")).find(x=>x.revision===2),snapshot=v.open(release.encrypted);
  for(const pool of snapshot)for(const n of pool.nodes)delete n.jmsServiceId;
  await db.tx(tx=>tx.put("releases",release.id,{...release,encrypted:v.seal(snapshot)}));
  assert.ok((await names()).includes("🟢 Renamed"));
  // An unpublished change to a different JMS service cannot recolor the published credentials.
  await s.resourceManager.node(r.id,node.id,{content:content(["JMS-3456789@unpublished"])},"test");
  assert.ok((await names()).includes("🔴 Renamed"));
  await db.tx(tx=>tx.put("releases",release.id,release));
  assert.ok((await names()).includes("🟢 Renamed"));
});

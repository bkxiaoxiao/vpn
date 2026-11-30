import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { JmsUsage, parseJmsUrl, parseJmsCounter, jmsServiceId, fetchJmsCounter } from "../lib/jms-usage.mjs";
import { openStore } from "../lib/db.mjs";
import { vault } from "../lib/security.mjs";
import { ControlService } from "../lib/service.mjs";
import { createControlServer } from "../server.mjs";

const token="11111111-2222-3333-4444-555555555555";
const url=`https://justmysocks6.net/members/getbwcounter.php?service=1453754&id=${token}`;
const counter={monthly_bw_limit_b:1000000000000,bw_counter_b:100107624461,bw_reset_day_of_month:10};
const content=names=>JSON.stringify({outbounds:names.map(tag=>({type:"trojan",tag,server:"edge.example.com",server_port:443,password:"private-node-secret",tls:{enabled:true}}))});
async function fixture(t) {
  const db=await openStore({file:":memory:"});t.after(()=>db.close());const v=vault("61".repeat(32));
  let calls=0;
  const s=new ControlService(db,v,{local:true},async()=>content(["JMS-1453754@edge-A","JMS-1453754@edge-B","JMS-796275@other"]),async input=>{assert.equal(parseJmsUrl(input).serviceId,"1453754");calls++;return parseJmsCounter(counter);});
  await s.init();
  const r=await s.addResource({name:"US",vendor:"JMS",url:"https://source.example.com/private-subscription"},"test");
  const second=await s.addResource({name:"Mixed",vendor:"Test",content:content(["JMS-1453754@edge-A","JMS-1342210@another"])},"test");
  const p=await s.pool({name:"Pool",sourceIds:[r.id]},null,"test");
  const e=await s.employee({name:"Employee",openId:"ou_test",dept:"Test",enabled:true,poolIds:[p.id]},null,"test");
  await s.publish({note:"initial"},"test");
  return {db,v,s,r,second,p,e,calls:()=>calls};
}
test("JMS URL/service matching is strict and counter reset day never becomes an expiry",()=>{
  assert.equal(parseJmsUrl(url,"1453754").serviceId,"1453754");
  assert.equal(jmsServiceId("JMS-1453754@host:443"),"1453754");assert.equal(jmsServiceId("unrelated"),null);
  for(const bad of [url.replace('https:','http:'),url.replace('justmysocks6.net','evil.example.com'),url.replace('/getbwcounter.php','/other.php'),url+'&service=1',url+'&extra=secret',url+'#fragment',url.replace(token,'not-a-key')])assert.throws(()=>parseJmsUrl(bad));
  assert.throws(()=>parseJmsUrl(url,"796275"),/不一致/);
  const info=parseJmsCounter(counter);assert.equal(info.remainingBytes,899892375539);assert.equal(info.resetDay,10);assert.equal(info.expiresAt,null);assert.equal(info.noExpiry,false);
  for(const bad of [{...counter,bw_counter_b:-1},{...counter,monthly_bw_limit_b:'1000'},{...counter,bw_reset_day_of_month:0},{...counter,bw_reset_day_of_month:32},{...counter,bw_counter_b:Number.MAX_SAFE_INTEGER+1},{}])assert.throws(()=>parseJmsCounter(bad));
  assert.equal(parseJmsCounter({...counter,bw_counter_b:2000000000000}).remainingBytes,0);
});
test("one encrypted JMS account auto-associates matching nodes across resources without quota duplication or changing grants",async t=>{
  const {s,db,v,r,second,calls}=await fixture(t);
  const before={resources:await db.list("resources"),pools:await db.list("pools"),employees:await db.list("employees"),releases:await db.list("releases")};
  const account=await s.jmsUsage.save({url,serviceId:"1453754"},"admin");assert.equal(account.serviceId,"1453754");assert.equal(calls(),1);
  const stored=(await db.list("jmsAccounts"))[0];assert.ok(!stored.encrypted.includes(token));assert.equal(v.open(stored.encrypted).url,url);
  const bootstrap=await s.bootstrap();assert.ok(!JSON.stringify(bootstrap).includes(token));assert.ok(!JSON.stringify(account).includes('encrypted'));assert.equal(bootstrap.jmsAccounts.length,1);
  const a=bootstrap.resources.find(x=>x.id===r.id), b=bootstrap.resources.find(x=>x.id===second.id);
  assert.equal(a.jmsServices.length,2);assert.equal(a.jmsServices.find(x=>x.serviceId==='1453754').nodeCount,2);
  assert.equal(a.jmsServices.find(x=>x.serviceId==='796275').account,null);
  assert.equal(b.jmsServices.find(x=>x.serviceId==='1342210').account,null);
  assert.equal(b.jmsServices.find(x=>x.serviceId==='1453754').account.info.totalBytes,counter.monthly_bw_limit_b);
  assert.deepEqual({resources:await db.list("resources"),pools:await db.list("pools"),employees:await db.list("employees"),releases:await db.list("releases")},before);
  const node=a.nodeDetails.find(n=>n.jmsServiceId==='1453754');await s.resourceManager.node(r.id,node.id,{name:"本地重命名"},"test");
  assert.equal((await s.bootstrap()).resources.find(x=>x.id===r.id).nodeDetails.find(n=>n.id===node.id).jmsServiceId,"1453754");
});
test("failed or mismatched JMS updates retain credentials and last successful values, with redacted errors",async t=>{
  const {s,db}=await fixture(t);await s.jmsUsage.save({url},"test");const before=(await db.list("jmsAccounts"))[0];
  await assert.rejects(s.jmsUsage.save({url,serviceId:"796275"},"test"),/不一致/);
  s.jmsFetcher=async()=>{throw Error(url)};
  await assert.rejects(s.jmsUsage.save({url},"test"),e=>e.status===502 && !e.message.includes(token));
  assert.deepEqual((await db.list("jmsAccounts"))[0],before);
  await assert.rejects(s.jmsUsage.refresh("1453754","test"),e=>e.status===502 && !e.message.includes(token));
  const after=(await db.list("jmsAccounts"))[0];assert.deepEqual(after.info,before.info);assert.equal(after.encrypted,before.encrypted);assert.ok(after.lastErrorAt);
});
test("resource inspection and scheduled refresh use unique JMS service caches even when subscription headers fail",async t=>{
  const {s,db,r,second,calls}=await fixture(t);await s.jmsUsage.save({url},"test");
  const original=await db.get("resources",r.id);
  s.fetcher=async()=>{throw Error('upstream unavailable')};
  const info=await s.inspectResource(r.id,"admin");assert.deepEqual(info.updatedJms,["1453754"]);assert.equal(info.headerError,true);
  assert.equal((await db.get("resources",r.id)).encrypted,original.encrypted);
  const manual=await s.inspectResource(second.id,"admin");assert.deepEqual(manual.updatedJms,["1453754"]);
  const count=calls();await s.refreshAll("scheduled",{dueOnly:true});assert.equal(calls(),count);
  const account=await db.get("jmsAccounts","1453754");await db.tx(tx=>tx.put("jmsAccounts",account.id,{...account,info:{...account.info,checkedAt:new Date(Date.now()-3600000).toISOString()}}));
  await s.refreshAll("scheduled",{dueOnly:true});assert.equal(calls(),count+1);
});
test("JMS network query pins public DNS, bounds response size and never follows credential-bearing redirects",async t=>{
  t.mock.method(dns,"lookup",async()=>[{address:"1.1.1.1",family:4}]);let calls=0,mode='ok';
  t.mock.method(https,"get",(_url,options,callback)=>{
    calls++;assert.equal(options.family,4);options.lookup('ignored',{},(_error,address)=>assert.equal(address,"1.1.1.1"));
    const req=new EventEmitter();req.destroy=e=>req.emit('error',e);
    queueMicrotask(()=>{const res=new EventEmitter();res.resume=()=>{};res.destroy=()=>{};res.statusCode=mode==='redirect'?302:200;res.headers={location:"https://evil.example.com/?id="+token};callback(res);
      res.emit('data',Buffer.from(mode==='large'?'x'.repeat(65537):mode==='invalid'?'private '+token:JSON.stringify(counter)));res.emit('end');req.emit('close');});return req;
  });
  assert.equal((await fetchJmsCounter(url)).usedBytes,counter.bw_counter_b);
  mode='redirect';await assert.rejects(fetchJmsCounter(url));assert.equal(calls,2);
  mode='large';await assert.rejects(fetchJmsCounter(url));mode='invalid';await assert.rejects(fetchJmsCounter(url),e=>!e.message.includes(token));
  const before=calls;t.mock.method(dns,"lookup",async()=>[{address:"127.0.0.1",family:4}]);await assert.rejects(fetchJmsCounter(url),/公网/);assert.equal(calls,before);
});
test("JMS association and refresh endpoints remain admin-only and same-origin, and return no query credential",async t=>{
  const config={local:false,dbFile:":memory:",dataKey:"61".repeat(32),base:"http://127.0.0.1"};
  const app=await createControlServer(config,{jmsFetcher:async()=>parseJmsCounter(counter)});await new Promise(r=>app.server.listen(0,"127.0.0.1",r));
  config.base="http://127.0.0.1:"+app.server.address().port;
  t.after(async()=>{app.server.closeAllConnections();await new Promise(r=>app.server.close(r));await app.db.close()});
  const admin=await app.auth.issue({role:"admin"}),employee=await app.auth.issue({role:"employee"});
  const request=(path,token,body,origin=config.base)=>fetch(config.base+path,{method:body?'POST':'GET',headers:{origin,...(token?{authorization:'Bearer '+token}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  for(const [path,body] of [["/api/jms/accounts",undefined],["/api/jms/accounts",{url}],["/api/jms/accounts/1453754/refresh",{}]]) {
    assert.equal((await request(path,undefined,body)).status,401);assert.equal((await request(path,employee,body)).status,403);
    if(body)assert.equal((await request(path,admin,body,"https://evil.example.com")).status,403);
  }
  const saved=await request('/api/jms/accounts',admin,{url,serviceId:'1453754'});assert.equal(saved.status,200);assert.ok(!(await saved.text()).includes(token));
  const refreshed=await request('/api/jms/accounts/1453754/refresh',admin,{});assert.equal(refreshed.status,200);assert.ok(!(await refreshed.text()).includes(token));
});

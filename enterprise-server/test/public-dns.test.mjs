import test from "node:test";
import assert from "node:assert/strict";
import { publicAddresses } from "../lib/public-dns.mjs";
import { NodeCountries } from "../lib/node-countries.mjs";
import { openStore } from "../lib/db.mjs";
import { ControlService } from "../lib/service.mjs";
import { vault } from "../lib/security.mjs";

test("public DNS retries an unavailable resolver and excludes CNAME, private and Fake-IP answers",async()=>{
 const calls=[];
 const fetcher=async(url,options)=>{calls.push(url);assert.equal(options.headers.accept,"application/dns-json");return{ok:true,json:async()=>url.hostname==="dns.google"?{Status:2}:{Status:0,Answer:[{type:1,data:"198.18.1.5"},{type:1,data:"8.8.8.8"},{type:5,data:"alias.example.com"},{type:28,data:"2001:4860:4860::8888"}]}};};
 assert.deepEqual(await publicAddresses("host.example.com",{fetcher}),[{address:"8.8.8.8",family:4},{address:"2001:4860:4860::8888",family:6}]);
 assert.equal(calls.length,4);assert.ok(calls.every(x=>x.searchParams.get("name")==="host.example.com"));
});
test("Fake-IP system DNS falls back to public addresses; concurrent lookups share the cache",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());let calls=0;
 const geo=new NodeCountries(db,{resolve:async()=>[{address:"198.18.1.6"}],resolvePublic:async()=>{calls++;return[{address:"8.8.8.8",family:4}]}});
 const nodes=[{id:"a",server:"host.example.com"}];await Promise.all([geo.refresh(nodes),geo.refresh(nodes)]);
 assert.equal(calls,1);assert.equal(await db.tx(async tx=>(await geo.countries(tx,nodes)).get("a")),"US");
 const row=(await db.list("nodeCountries"))[0];assert.equal(row.countryIp,"8.8.8.8");assert.equal(row.source,"public-dns");assert.equal(row.lookupVersion,2);
});
test("unknown IPv6 does not erase a known IPv4 country, and private IPs are never geolocated",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());
 const geo=new NodeCountries(db,{resolve:async()=>[{address:"2001:4860:4860::8888"},{address:"8.8.8.8"},{address:"192.168.1.1"}],locate:ip=>ip==="8.8.8.8"?"US":null});
 await geo.refresh([{id:"a",server:"host.example.com"}]);const row=(await db.list("nodeCountries"))[0];assert.equal(row.countryCode,"US");assert.equal(row.countryIp,"8.8.8.8");assert.equal(row.ips.length,2);
});
test("a delayed country lookup cannot indefinitely block an authorized connection",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());const geo=new NodeCountries(db);let finish;
 geo.refresh=()=>new Promise(resolve=>finish=resolve);
 await geo.ensure([{server:"slow.example.com"}],{timeout:10});finish();
 geo.refresh=async()=>{throw new Error("metadata unavailable");};await geo.ensure([]);
});
test("admin bootstrap populates domain countries without changing resources, grants or releases",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());const s=new ControlService(db,vault("91".repeat(32)),{local:true});await s.init();
 s.countries=new NodeCountries(db,{resolve:async()=>[{address:"8.8.8.8"}],resolvePublic:async()=>[]});
 await s.addResource({name:"Test",vendor:"Test",content:JSON.stringify({outbounds:[{type:"trojan",tag:"Test",server:"edge.example.com",server_port:443,password:"synthetic"}]})},"test");
 const before=await db.list("resources");const b=await s.bootstrap();assert.equal(b.resources[0].nodeDetails[0].countryCode,"US");assert.deepEqual(await db.list("resources"),before);assert.deepEqual(await db.list("releases"),[]);assert.deepEqual(await db.list("employees"),[]);
});
test("warming a large country cache uses one transaction instead of blocking the database queue per host",async t=>{
 const db=await openStore({file:":memory:"});t.after(()=>db.close());let transactions=0;const original=db.tx.bind(db);db.tx=fn=>{transactions++;return original(fn);};
 const geo=new NodeCountries(db,{resolve:async()=>[{address:"8.8.8.8"}]});
 await geo.refresh(Array.from({length:40},(_,i)=>({id:String(i),server:`edge${i}.example.com`})));
 assert.equal(transactions,1);assert.equal((await db.list("nodeCountries")).length,40);
});

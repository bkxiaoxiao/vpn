import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BrowserController, PREFERENCES_KEY, SESSION_KEY, validatePolicy, validateProxy, proxyConfig, serverURL, DEFAULT_SERVER } from "../controller.js";
const id="lkajbjlcaenibabpgelakmiobigccegk",clone=v=>structuredClone(v),expiry=()=>new Date(Date.now()+8*3600000).toISOString();
function area(){const data={};return{data,async get(k){return{[k]:clone(data[k])}},async set(v){Object.assign(data,clone(v))},async setAccessLevel(v){this.accessLevel=v}}}
function fixture(){
 const apiCalls=[],sets=[],clears=[],local=area(),session=area();let effective={levelOfControl:"controllable_by_this_extension",value:{mode:"system"}},failure=0,connected=false,routeId="a",revision=1,exchanges=0,flowURL,removed=false;
 const endpoint=k=>({a:{scheme:"https",host:"node.example.com",port:443,username:"secret-user",password:"secret-password-"+revision},b:{scheme:"http",host:"other.example.com",port:8080},c:{scheme:"socks5",host:"2001:4860:4860::8888",port:1080}}[k]),fingerprint=k=>"fingerprint-"+k+"-"+revision;
 const policy=()=>({mode:"direct",authentication:"feishu",revision:3,expiresAt:expiry(),deviceId:"device-test",routes:[{id:"a",name:"US A",protocol:"http"},{id:"b",name:"JP B",protocol:"http"},{id:"c",name:"JP SOCKS",protocol:"socks"}].filter(r=>!removed||r.id!=="a"),resourcePools:[...(!removed?[{id:"us",name:"US",routes:["a"]}]:[]),{id:"jp",name:"JP",routes:["b","c"]}],excludedRoutes:[{name:"SS",reason:"Chrome 不支持 shadowsocks 直连"}],connection:{enabled:connected&&(!removed||routeId!=="a"),ready:connected&&(!removed||routeId!=="a"),routeId:connected?routeId:"",fingerprint:connected?fingerprint(routeId):""}});
 const chrome={runtime:{id},storage:{local,session},alarms:{async create(){}},identity:{getRedirectURL:p=>`https://${id}.chromiumapp.org/${p}`,async launchWebAuthFlow(v){flowURL=v;return`https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`}},proxy:{settings:{async get(){return clone(effective)},async set(v){sets.push(clone(v));effective={levelOfControl:"controlled_by_this_extension",value:v.value}},async clear(v){clears.push(clone(v));if(effective.levelOfControl==="controlled_by_this_extension")effective={levelOfControl:"controllable_by_this_extension",value:{mode:"system"}}}}}};
 const fetcher=async(url,options)=>{const path=new URL(url).pathname,body=options.body?JSON.parse(options.body):undefined;apiCalls.push({url,path,body,headers:options.headers});if(failure&&!path.includes("/auth/"))return new Response(JSON.stringify({error:failure===403?"设备已停用":"服务暂时不可用"}),{status:failure});let result;
 if(path.endsWith("/auth/start"))result={authorizationURL:DEFAULT_SERVER+"/auth/desktop/start?state=test-only",transactionId:"test-transaction"};
 else if(path.endsWith("/auth/exchange")){exchanges++;result={authentication:"feishu",token:"secret-token",name:"测试员工",deviceId:"device-test",expiresAt:expiry()}}
 else if(path.endsWith("/session/renew"))result={authentication:"feishu",deviceId:"device-test",expiresAt:expiry()};
 else if(path==="/api/browser/direct/connect"||path==="/api/browser/direct/select"){connected=true;routeId=body.routeId;result={...policy(),proxy:{...endpoint(routeId),fingerprint:fingerprint(routeId),expiresAt:expiry()}}}
 else if(path==="/api/browser/direct/disconnect"||path==="/api/browser/logout"){connected=false;result={ok:true}}
 else if(path==="/api/browser/direct/policy")result=policy();else throw Error("Unexpected endpoint "+path);return new Response(JSON.stringify(result),{status:200})};
 return{controller:new BrowserController(chrome,{fetcher}),chrome,apiCalls,sets,clears,policy,fail(s){failure=s},control(v){effective=v},updateEndpoint(){revision++},removeActive(){removed=true},get exchanges(){return exchanges},get flowURL(){return flowURL}};
}
const pac=config=>new Function(config.pacScript.data+";return FindProxyForURL;")();
test("default browser fetch keeps the WorkerGlobalScope receiver through login and connect",async t=>{
 const f=fixture(),transport=f.controller.fetcher;
 t.mock.method(globalThis,"fetch",function(url,options){
  assert.equal(this,globalThis,"browser fetch requires the WorkerGlobalScope receiver");
  return transport(url,options);
 });
 const controller=new BrowserController(f.chrome);
 assert.equal((await controller.login()).authenticated,true);
 assert.equal(f.exchanges,1);
 assert.equal((await controller.connect()).connected,true);
});
test("manifest keeps fixed identity, is direct version 0.1.4 and disables native/incognito",async()=>{
 const m=JSON.parse(await readFile(new URL("../manifest.json",import.meta.url))),hex=createHash("sha256").update(Buffer.from(m.key,"base64")).digest("hex").slice(0,32);assert.equal([...hex].map(c=>String.fromCharCode(97+parseInt(c,16))).join(""),id);assert.equal(m.version,"0.1.4");assert.equal(m.incognito,"not_allowed");assert.ok(!m.permissions.includes("nativeMessaging"));
});
test("Feishu PKCE binds callback; secrets remain session-only and public popup state stays sanitized",async()=>{
 const f=fixture(),s=await f.controller.login(),a=f.apiCalls.find(c=>c.path.endsWith("/auth/start")),b=f.apiCalls.find(c=>c.path.endsWith("/auth/exchange"));assert.equal(s.authenticated,true);assert.equal(s.mode,"direct");assert.equal(a.body.extensionId,id);assert.equal(a.body.challenge,createHash("sha256").update(b.body.verifier).digest("base64url"));assert.equal(f.flowURL.interactive,true);assert.equal(a.headers.authorization,undefined);assert.deepEqual(f.chrome.storage.session.accessLevel,{accessLevel:"TRUSTED_CONTEXTS"});assert.deepEqual(Object.keys(f.chrome.storage.local.data[PREFERENCES_KEY]).sort(),["installationId","serverAddress"]);assert.equal(f.chrome.storage.session.data[SESSION_KEY].token,"secret-token");assert.ok(!JSON.stringify(s).includes("secret-token"));assert.ok(!JSON.stringify(f.chrome.storage.local.data).includes("secret"));
});
test("wrong, duplicate and foreign callbacks cannot exchange tickets",async()=>{
 for(const url of[`https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=wrong`,`https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&ticket=duplicate&transaction=test-transaction`,`https://evil.example/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`]){const f=fixture();f.chrome.identity.launchWebAuthFlow=async()=>url;assert.equal((await f.controller.login()).authenticated,false);assert.equal(f.exchanges,0)}
});
test("authorized upstream connects without gateway or ACK in current normal Chrome profile only",async()=>{
 const f=fixture();await f.controller.login();const s=await f.controller.connect();assert.equal(s.connected,true);assert.equal(f.sets.length,1);assert.equal(f.sets[0].scope,"regular_only");const c=f.sets[0].value;assert.equal(c.pacScript.mandatory,true);assert.equal(pac(c)("https://example.com","example.com"),"HTTPS node.example.com:443");assert.equal(pac(c)(DEFAULT_SERVER,new URL(DEFAULT_SERVER).hostname),"DIRECT");assert.equal(pac(c)("https://accounts.feishu.cn","accounts.feishu.cn"),"DIRECT");assert.ok(!f.apiCalls.some(c=>/gateway|heartbeat|snapshot/.test(c.path)));for(const secret of["secret-token","secret-user","secret-password"])assert.ok(!JSON.stringify(s).includes(secret));
});
test("HTTP, HTTPS and anonymous SOCKS4/5 map correctly, including IPv6 authority",()=>{
 for(const[scheme,label]of[["http","PROXY"],["https","HTTPS"],["socks4","SOCKS4"],["socks5","SOCKS5"]]){const c=proxyConfig({scheme,host:"2001:4860:4860::8888",port:1080},DEFAULT_SERVER,id);assert.equal(pac(c)("https://example.com","example.com"),`${label} [2001:4860:4860::8888]:1080`);assert.ok(!c.pacScript.data.includes("; DIRECT"))}
});
test("proxy credentials exist before Chrome emits first authentication challenge",async()=>{
 const f=fixture();await f.controller.login();const original=f.chrome.proxy.settings.set;f.chrome.proxy.settings.set=async v=>{assert.equal((await f.controller.proxyCredentials({isProxy:true,requestId:"early",challenger:{host:"node.example.com",port:443}})).authCredentials.password,"secret-password-1");return original(v)};assert.equal((await f.controller.connect()).connected,true);
});
test("pool filtering retains active route; switching directly updates only this profile proxy",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();let s=await f.controller.choosePool("jp");assert.equal(s.activeRouteId,"a");assert.equal(s.selectedRouteId,"b");s=await f.controller.chooseRoute("b");assert.equal(s.activeRouteId,"b");assert.equal(f.sets.length,2);assert.equal(pac(f.sets.at(-1).value)("http://example.com","example.com"),"PROXY other.example.com:8080");await f.controller.chooseRoute("foreign");assert.equal(f.apiCalls.filter(c=>c.path.endsWith("/select")).length,1);
});
test("auth answers exact HTTP proxy challenges only, bounded retries, never SOCKS",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();const d={isProxy:true,requestId:"one",challenger:{host:"node.example.com",port:443}};for(const v of[{...d,isProxy:false},{...d,challenger:{host:"evil.example",port:443}},{...d,challenger:{host:"node.example.com",port:80}}])assert.deepEqual(await f.controller.proxyCredentials(v),{});assert.equal((await f.controller.proxyCredentials(d)).authCredentials.password,"secret-password-1");await f.controller.proxyCredentials(d);assert.deepEqual(await f.controller.proxyCredentials(d),{cancel:true});f.controller.finishRequest("one");assert.ok((await f.controller.proxyCredentials(d)).authCredentials);await f.controller.choosePool("jp");await f.controller.chooseRoute("c");assert.deepEqual(await f.controller.proxyCredentials({isProxy:true,requestId:"socks",challenger:{host:"2001:4860:4860::8888",port:1080}}),{});
});
test("transient service failure retains connection while authoritative revocation clears login",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();f.fail(503);await f.controller.maintain();let s=await f.controller.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,true);f.fail(403);await f.controller.maintain();s=await f.controller.publicState();assert.equal(s.authenticated,false);assert.equal(s.connected,false);assert.equal(f.chrome.storage.session.data[SESSION_KEY].proxy,null);
});
test("updated endpoint credentials automatically refresh same authorized node without Feishu relogin",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();f.updateEndpoint();await f.controller.maintain();const s=await f.controller.publicState();assert.equal(s.connected,true);assert.equal(s.authenticated,true);assert.equal(s.activeRouteId,"a");assert.equal(f.exchanges,1);assert.equal(f.sets.length,2);assert.equal(f.controller.session.proxy.password,"secret-password-2");
});
test("removing active node stops browser proxy but retains valid Feishu identity",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();f.removeActive();await f.controller.maintain();const s=await f.controller.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,false);
});
test("logout during pending direct connect rejects late settings and cleans captured binding",async()=>{
 const f=fixture();await f.controller.login();const original=f.controller.fetcher;let resume;f.controller.fetcher=async(u,o)=>{const r=await original(u,o);if(u.endsWith("/direct/connect"))await new Promise(done=>resume=done);return r};const connecting=f.controller.connect();while(!resume)await new Promise(r=>setImmediate(r));await f.controller.logout();resume();await connecting;assert.equal((await f.controller.publicState()).authenticated,false);assert.equal(f.sets.length,0);assert.equal(f.apiCalls.filter(c=>c.path.endsWith("/direct/disconnect")).at(-1).headers.authorization,"Bearer secret-token");
});
test("other extensions and enterprise policy cannot be overwritten; failure keeps login and cancels binding",async()=>{
 for(const levelOfControl of["controlled_by_other_extensions","not_controllable"]){const f=fixture();await f.controller.login();f.control({levelOfControl,value:{mode:"system"}});const s=await f.controller.connect();assert.equal(s.connected,false);assert.equal(s.authenticated,true);assert.equal(f.sets.length,0);assert.ok(f.apiCalls.some(c=>c.path.endsWith("/direct/disconnect")))}
});
test("expired policy during service outage stops proxy but keeps login for retry",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();f.controller.session.policy.expiresAt=new Date(Date.now()-1).toISOString();f.fail(503);await f.controller.maintain();const s=await f.controller.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,false);
});
test("worker suspension restores session; browser restart clears only own Chrome setting",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();const resumed=new BrowserController(f.chrome,{fetcher:async()=>{throw Error("unused")}});assert.equal((await resumed.publicState()).connected,true);f.control({levelOfControl:"controlled_by_other_extensions",value:{mode:"fixed_servers",rules:{singleProxy:{host:"other.example"}}}});await resumed.restart();assert.equal((await resumed.publicState()).authenticated,false);assert.equal((await f.chrome.proxy.settings.get()).value.rules.singleProxy.host,"other.example");
});
test("upgrade clears old gateway proxy, keeps Feishu token and synchronizes direct list",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();f.chrome.storage.session.data[SESSION_KEY].policy.mode="gateway";const updated=new BrowserController(f.chrome,{fetcher:f.controller.fetcher});let s=await updated.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,false);assert.equal(s.resourcePools.length,0);await updated.sync();assert.equal((await updated.publicState()).resourcePools.length,2);
});
test("upgrading a disconnected gateway session never displays stale unsupported routes",async()=>{
 const f=fixture();await f.controller.login();const cached=f.chrome.storage.session.data[SESSION_KEY];cached.policy.mode="gateway";cached.policy.routes[0].protocol="vless";
 const updated=new BrowserController(f.chrome,{fetcher:f.controller.fetcher}),s=await updated.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,false);assert.equal(s.routes.length,0);assert.equal(s.selectedRouteId,"");
});
test("logout during interactive OAuth cannot install a late identity",async()=>{
 const f=fixture();let resume;f.chrome.identity.launchWebAuthFlow=()=>new Promise(r=>resume=r);const login=f.controller.login();while(!resume)await new Promise(r=>setImmediate(r));await f.controller.logout();resume(`https://${id}.chromiumapp.org/auth/callback?ticket=test-only-ticket-at-least-20&transaction=test-transaction`);await login;assert.equal((await f.controller.publicState()).authenticated,false);assert.equal(f.exchanges,0);
});
test("unsupported protocols, authenticated SOCKS, foreign fingerprint and malformed policy fail closed",()=>{
 const f=fixture(),p=f.policy();p.connection={enabled:true,ready:true,routeId:"a",fingerprint:"fp"};const base={scheme:"https",host:"edge.example.com",port:443,fingerprint:"fp",expiresAt:expiry()};for(const scheme of["ss","vless","socks4a"])assert.throws(()=>validateProxy({...base,scheme},p));assert.throws(()=>validateProxy({...base,scheme:"socks5",username:"private",password:"secret"},p),/SOCKS/);assert.throws(()=>validateProxy({...base,fingerprint:"other"},p),/授权/);p.resourcePools[0].routes.push("foreign");assert.throws(()=>validatePolicy(p),/未授权/);for(const v of["http://example.com","https://u:p@example.com","https://example.com/path","https://example.com?token=x"])assert.throws(()=>serverURL(v));
});
test("empty compatible-node list keeps Feishu login and offers no connection",async()=>{
 const f=fixture(),base=f.controller.fetcher;
 f.controller.fetcher=async(u,o)=>u.endsWith("/direct/policy")?new Response(JSON.stringify({...f.policy(),routes:[],resourcePools:[],connection:{enabled:false,ready:false,routeId:"",fingerprint:""}})):base(u,o);
 const s=await f.controller.login();assert.equal(s.authenticated,true);assert.equal(s.routes.length,0);assert.equal(s.connected,false);assert.match(s.message,/分配/);assert.equal(s.excludedRoutes[0].name,"SS");assert.match(s.excludedRoutes[0].reason,/不支持/);
});
test("extra TLS parameters and malformed IPv6 cannot be silently applied",()=>{
 const p=fixture().policy();p.connection={enabled:true,ready:true,routeId:"a",fingerprint:"fp"};const base={scheme:"https",host:"edge.example.com",port:443,fingerprint:"fp",expiresAt:expiry()};
 assert.throws(()=>validateProxy({...base,tls:{insecure:true}},p),/附加参数/);assert.throws(()=>validateProxy({...base,host:"::::"},p),/IPv6/);
});
test("applying proxy settings never proves connectivity; a real tunnel failure preserves identity and survives maintenance",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();
 assert.equal((await f.controller.publicState()).connectionStatus,"unknown");
 const request={requestId:"nav-fail",tabId:4,type:"main_frame",url:"https://example.com/?private=not-stored"};
 await f.controller.observeNavigationStart(request);
 await f.controller.observeNavigationResult({...request,error:"net::ERR_TUNNEL_CONNECTION_FAILED"});
 let s=await f.controller.publicState();assert.equal(s.connectionStatus,"failed");assert.equal(s.connected,true);assert.equal(s.authenticated,true);assert.match(s.message,/ERR_TUNNEL_CONNECTION_FAILED/);
 await f.controller.maintain();s=await f.controller.publicState();assert.equal(s.connectionStatus,"failed");assert.match(s.message,/隧道连接失败/);
 assert.ok(!JSON.stringify(f.chrome.storage.session.data).includes("not-stored"));
});
test("only an uncached ordinary navigation through this extension verifies the active binding",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();
 for(const [i,fields] of [{url:DEFAULT_SERVER},{url:"https://accounts.feishu.cn/login"},{type:"xmlhttprequest"},{tabId:-1},{fromCache:true},{statusCode:503},{error:"net::ERR_NAME_NOT_RESOLVED"}].entries()){
  const d={requestId:"ignored-"+i,tabId:4,type:"main_frame",url:"https://example.com",statusCode:200,...fields};
  await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult(d);assert.equal((await f.controller.publicState()).connectionStatus,"unknown");
 }
 const d={requestId:"verified",tabId:4,type:"main_frame",url:"https://example.com"};await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,statusCode:200,fromCache:false});
 assert.equal((await f.controller.publicState()).connectionStatus,"verified");
});
test("late navigation results cannot verify a switched node or a proxy controlled by another extension",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();
 const d={requestId:"old",tabId:4,type:"main_frame",url:"https://example.com"};await f.controller.observeNavigationStart(d);await f.controller.choosePool("jp");await f.controller.chooseRoute("b");
 await f.controller.observeNavigationResult({...d,statusCode:200});assert.equal((await f.controller.publicState()).connectionStatus,"unknown");
 const another={...d,requestId:"another"};await f.controller.observeNavigationStart(another);f.control({levelOfControl:"controlled_by_other_extensions",value:{mode:"system"}});
 await f.controller.observeNavigationResult({...another,statusCode:200});assert.equal((await f.controller.publicState()).connectionStatus,"unknown");
});
test("successful browsing can recover a failed node, but logout discards outstanding observations",async()=>{
 const f=fixture();await f.controller.login();await f.controller.connect();
 const d={requestId:"recovery",tabId:4,type:"main_frame",url:"https://example.com"};
 await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,error:"net::ERR_PROXY_CONNECTION_FAILED"});assert.equal((await f.controller.publicState()).connectionStatus,"failed");
 await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,statusCode:204});assert.equal((await f.controller.publicState()).connectionStatus,"verified");
 await f.controller.observeNavigationStart(d);await f.controller.logout();await f.controller.observeNavigationResult({...d,statusCode:200});const s=await f.controller.publicState();assert.equal(s.authenticated,false);assert.equal(s.connectionStatus,"unknown");
});
function latencyFixture() {
 const f=fixture(),base=f.controller.fetcher,removed=[],updated=[];let responseTransform=x=>x,tick=0;
 const endpoints={a:{scheme:"https",host:"node.example.com",port:443,username:"secret-user",password:"secret-password-1"},b:{scheme:"http",host:"other.example.com",port:8080},c:{scheme:"socks5",host:"2001:4860:4860::8888",port:1080}};
 f.controller.fetcher=async(u,o)=>{
  if(!u.endsWith("/direct/probes"))return base(u,o);
  const poolId=JSON.parse(o.body).poolId,pool=f.policy().resourcePools.find(p=>p.id===poolId),expiresAt=expiry();
  return new Response(JSON.stringify(responseTransform({mode:"direct",authentication:"feishu",deviceId:"device-test",revision:3,poolId,expiresAt,proxies:pool.routes.map(routeId=>({routeId,proxy:{...endpoints[routeId],fingerprint:"probe-"+routeId,expiresAt}}))})));
 };
 f.controller.latency.clock=()=>tick;
 let onUpdate=async(tabId,url)=>{
  const d={tabId,url,type:"main_frame",requestId:"probe-request-"+updated.length};
  await f.controller.observeNavigationStart(d);tick+=37;f.controller.latency.observeResult({...d,statusCode:204,fromCache:false});
 };
 f.chrome.tabs={async create(){return{id:44,url:"about:blank"}},async get(){return{id:44,url:"about:blank"}},async update(tabId,{url}){updated.push(url);await onUpdate(tabId,url)},async remove(tabId){removed.push(tabId)}};
 return Object.assign(f,{removed,updated,transport(fn){responseTransform=fn},onUpdate(fn){onUpdate=fn}});
}
test("pool HTTPS probes preserve normal routing, measure each node, keep credentials out of popup and restore PAC",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();await f.controller.choosePool("jp");
 const original=f.sets.at(-1).value;await f.controller.testPool();const finished=f.controller.latency.run.finished;await finished;
 const s=await f.controller.publicState();assert.equal(s.probing,false);assert.equal(s.activeRouteId,"a");assert.equal(s.connected,true);assert.equal(s.connectionStatus,"unknown");
 assert.equal(s.latencies.b.delayMs,37);assert.equal(s.latencies.c.delayMs,37);assert.equal(f.updated.length,2);assert.deepEqual(f.removed,[44]);assert.deepEqual(f.sets.at(-1).value,original);
 for(const set of f.sets.filter(x=>x.value.pacScript.data.includes("Relay latency probe"))){const route=pac(set.value);assert.equal(route("https://business.example/","business.example"),"HTTPS node.example.com:443");assert.equal(route(DEFAULT_SERVER,new URL(DEFAULT_SERVER).hostname),"DIRECT");assert.notEqual(route("https://cp.cloudflare.com/generate_204","cp.cloudflare.com"),"HTTPS node.example.com:443");}
 assert.ok(!JSON.stringify(s).includes("secret-"));assert.ok(!JSON.stringify(f.chrome.storage.session.data).includes("relay_probe="));
});
test("probe credentials are bound to exact tab, nonce, request, proxy challenger and two retries",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();
 f.onUpdate(async(tabId,url)=>{
  const d={tabId,url,type:"main_frame",requestId:"probe-auth"};await f.controller.observeNavigationStart(d);
  const auth={...d,isProxy:true,challenger:{host:"node.example.com",port:443}};
  for(const changed of[{url:url+"foreign"},{requestId:"foreign"},{isProxy:false},{challenger:{host:"evil.example",port:443}}])assert.deepEqual(await f.controller.proxyCredentials({...auth,...changed}),{});
  assert.equal((await f.controller.proxyCredentials(auth)).authCredentials.password,"secret-password-1");assert.ok((await f.controller.proxyCredentials(auth)).authCredentials);assert.deepEqual(await f.controller.proxyCredentials(auth),{cancel:true});
  f.controller.latency.observeResult({...d,error:"net::ERR_TUNNEL_CONNECTION_FAILED"});
 });
 await f.controller.testPool();await f.controller.latency.run.finished;
 const s=await f.controller.publicState();assert.equal(s.latencies.a.status,"failed");assert.equal(s.authenticated,true);assert.equal(s.connectionStatus,"unknown");
});
test("logout drains delayed Chrome probe settings before final clear and never restores after logout",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();
 const get=f.chrome.proxy.settings.get;let release,delayed=false;
 f.chrome.proxy.settings.get=async(...a)=>{if(f.controller.session.probeInterrupted&&!delayed){delayed=true;await new Promise(r=>release=r)}return get(...a)};
 await f.controller.testPool();while(!release)await new Promise(r=>setImmediate(r));
 const loggingOut=f.controller.logout();release();await loggingOut;
 const s=await f.controller.publicState();assert.equal(s.authenticated,false);assert.equal(s.connected,false);assert.equal(s.probing,false);assert.equal(f.updated.length,0);assert.equal((await get()).levelOfControl,"controllable_by_this_extension");
});
test("timeouts, endpoint account conflicts and another extension takeover never fabricate a delay or overwrite ownership",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();f.controller.latency.timeout=5;f.onUpdate(async()=>{});
 await f.controller.testPool();await f.controller.latency.run.finished;assert.equal((await f.controller.publicState()).latencies.a.status,"timeout");
 f.transport(data=>({...data,proxies:data.proxies.map(p=>({...p,proxy:{...p.proxy,password:"different-account"}}))}));
 const count=f.updated.length;await f.controller.testPool();await f.controller.latency.run.finished;assert.equal((await f.controller.publicState()).latencies.a.status,"skipped");assert.equal(f.updated.length,count);
 f.transport(x=>x);f.onUpdate(async(tabId,url)=>{const d={tabId,url,requestId:"takeover",type:"main_frame"};await f.controller.observeNavigationStart(d);f.control({levelOfControl:"controlled_by_other_extensions",value:{mode:"system"}});f.controller.latency.observeResult({...d,statusCode:204})});
 await f.controller.testPool();await f.controller.latency.run.finished;assert.equal((await f.chrome.proxy.settings.get()).levelOfControl,"controlled_by_other_extensions");assert.equal((await f.controller.publicState()).latencies.a.status,"skipped");
});
test("worker recovery restores a stranded probe PAC and closes only its own saved test tab",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();const stored=f.chrome.storage.session.data[SESSION_KEY];stored.probeInterrupted=true;stored.probeTabId=44;stored.probeTabToken="test-owned";
 f.control({levelOfControl:"controlled_by_this_extension",value:proxyConfig(f.controller.session.proxy,DEFAULT_SERVER,id,{scheme:"http",host:"other.example.com",port:8080,probeToken:"test-owned"})});
 const resumed=new BrowserController(f.chrome,{fetcher:f.controller.fetcher});await resumed.publicState();assert.deepEqual(f.removed,[44]);assert.ok(!(await f.chrome.proxy.settings.get()).value.pacScript.data.includes("Relay latency probe"));assert.equal(f.chrome.storage.session.data[SESSION_KEY].probeInterrupted,false);
});
test("probe restoration failure safely disconnects while retaining Feishu login",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();let temporaryApplied=false;const set=f.chrome.proxy.settings.set;
 f.chrome.proxy.settings.set=async value=>{if(value.value.pacScript.data.includes("Relay latency probe"))temporaryApplied=true;else if(temporaryApplied)throw Error("restore denied");return set(value)};
 await f.controller.testPool();await f.controller.latency.run.finished;const s=await f.controller.publicState();assert.equal(s.authenticated,true);assert.equal(s.connected,false);assert.match(s.message,/安全断开/);assert.equal((await f.chrome.proxy.settings.get()).levelOfControl,"controllable_by_this_extension");
});
test("slow pool probing renews the same binding and refreshes probe authorization without selecting a route",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();await f.controller.choosePool("jp");let elapsed=0,fetches=0;const start=Date.now();f.controller.now=()=>start+elapsed;f.transport(data=>{fetches++;return data});
 f.onUpdate(async(tabId,url)=>{const d={tabId,url,type:"main_frame",requestId:"slow-"+elapsed};await f.controller.observeNavigationStart(d);elapsed+=25000;f.controller.latency.observeResult({...d,statusCode:204})});
 const connects=f.apiCalls.filter(c=>/\/(connect|select)$/.test(c.path)).length;
 await f.controller.testPool();await f.controller.latency.run.finished;assert.equal(fetches,2);assert.equal(f.apiCalls.filter(c=>/\/(connect|select)$/.test(c.path)).length,connects);assert.equal((await f.controller.publicState()).connected,true);assert.equal((await f.controller.publicState()).activeRouteId,"a");
});
test("disconnected or foreign pool probe configurations cannot create a test route",async()=>{
 const f=latencyFixture();await f.controller.login();await assert.rejects(f.controller.testPool(),/先连接/);await f.controller.connect();
 f.transport(data=>({...data,proxies:[{...data.proxies[0],routeId:"foreign"}]}));const before=f.sets.length;await f.controller.testPool();await f.controller.latency.run.finished;assert.equal(f.sets.length,before);assert.equal(f.updated.length,0);assert.equal((await f.controller.publicState()).authenticated,true);
});
test("in-flight authorization maintenance cannot race a newly started probe PAC",async()=>{
 const f=latencyFixture();await f.controller.login();await f.controller.connect();f.controller.maintenanceRunning=true;const before=f.sets.length;
 await assert.rejects(f.controller.testPool(),/其他操作/);assert.equal(f.sets.length,before);assert.equal(f.updated.length,0);assert.equal(f.controller.latency.running,false);
});
test("toolbar icon is gray until a real verified connection, and gray again after tunnel failure or ownership loss",async()=>{
 const f=fixture(),icons=[];f.controller.iconFactory=active=>({16:{active}});f.chrome.action={async setIcon({imageData}){icons.push(imageData[16].active)},async setTitle(){}};
 await f.controller.login();await f.controller.connect();assert.deepEqual(icons,[false]);
 const d={tabId:4,url:"https://example.com",type:"main_frame",requestId:"icon"};await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,statusCode:200});assert.equal(icons.at(-1),true);
 await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,error:"net::ERR_TUNNEL_CONNECTION_FAILED"});assert.equal(icons.at(-1),false);
 await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,statusCode:200});assert.equal(icons.at(-1),true);
 f.control({levelOfControl:"controlled_by_other_extensions",value:{mode:"system"}});await f.controller.refreshToolbarIcon();assert.equal(icons.at(-1),false);await f.controller.logout();assert.equal(icons.at(-1),false);
});
test("delayed toolbar ownership checks cannot restore a colored icon after disconnect",async()=>{
 const f=fixture(),icons=[];f.controller.iconFactory=active=>({16:{active}});f.chrome.action={async setIcon({imageData}){icons.push(imageData[16].active)}};
 await f.controller.login();await f.controller.connect();const d={tabId:4,url:"https://example.com",type:"main_frame",requestId:"colored"};await f.controller.observeNavigationStart(d);await f.controller.observeNavigationResult({...d,statusCode:200});assert.equal(icons.at(-1),true);
 const get=f.chrome.proxy.settings.get;let release,paused=false;f.chrome.proxy.settings.get=async(...args)=>{if(!paused){paused=true;await new Promise(r=>release=r)}return get(...args)};
 const updating=f.controller.refreshToolbarIcon();while(!release)await new Promise(r=>setImmediate(r));const disconnecting=f.controller.disconnect();while(f.controller.session.connected)await new Promise(r=>setImmediate(r));release();await Promise.all([updating,disconnecting]);assert.equal(icons.at(-1),false);
});

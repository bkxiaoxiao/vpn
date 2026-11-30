import https from "node:https";
import dns from "node:dns/promises";
import { fail, now } from "./security.mjs";
import { isPublicIp } from "./subscriptions.mjs";

export function jmsServiceId(node) {
  return /\bJMS-([1-9]\d{0,15})(?=@|\b)/i.exec(String(node || ""))?.[1] || null;
}
export function jmsNodeService(node, data) {
  return jmsServiceId(data?.overrides?.[node.id]?.replacement?.tag) || jmsServiceId(node.name)
    || jmsServiceId(data?.nodes?.find(n => n.id === node.id)?.name);
}
export function parseJmsUrl(input, expectedServiceId) {
  let url;
  try { url = new URL(input); } catch { fail("请填写有效的 JMS 流量查询链接"); }
  const allowed = new Set(["justmysocks.net", "justmysocks6.net"]);
  if (url.protocol !== "https:" || !allowed.has(url.hostname) || url.port || url.username || url.password || url.hash || url.pathname !== "/members/getbwcounter.php")
    fail("仅支持 JustMySocks 官方 HTTPS Bandwidth Counter API 链接");
  const serviceId = url.searchParams.get("service"), key = url.searchParams.get("id");
  if (!/^[1-9]\d{0,15}$/.test(serviceId || "") || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key || "")
    || url.searchParams.getAll("service").length !== 1 || url.searchParams.getAll("id").length !== 1
    || [...url.searchParams.keys()].some(k => !["service", "id"].includes(k))) fail("JMS 查询链接的 service 或 id 参数无效");
  if (expectedServiceId !== undefined && String(expectedServiceId) !== serviceId) fail("查询链接的 service 与所选服务 ID 不一致");
  return { url:url.toString(), serviceId };
}
export function parseJmsCounter(data, checkedAt = now()) {
  const total = data?.monthly_bw_limit_b, used = data?.bw_counter_b, day = data?.bw_reset_day_of_month;
  if (![total,used].every(n => Number.isSafeInteger(n) && n >= 0) || !Number.isInteger(day) || day < 1 || day > 31)
    fail("JMS 流量查询返回了无效数据",502);
  return { source:"jms-bandwidth-counter", checkedAt, available:true, totalBytes:total, usedBytes:used,
    remainingBytes:Math.max(0,total-used), resetDay:day, expiresAt:null, noExpiry:false, unlimited:false };
}
export async function fetchJmsCounter(input) {
  const {url} = parseJmsUrl(input), u = new URL(url);
  const addresses = await dns.lookup(u.hostname,{all:true});
  if (!addresses.length || addresses.some(a => !isPublicIp(a.address))) fail("JMS 查询目标不是允许的公网地址");
  const a=addresses[0];
  const body = await new Promise((resolve,reject) => {
    const req=https.get(u,{family:a.family,lookup:(_host,_options,cb)=>cb(null,a.address,a.family),agent:false,
      headers:{"user-agent":"Relay/0.1","accept":"application/json","accept-encoding":"identity"}},res=>{
      // Never forward the query credential to a redirect target.
      if(res.statusCode!==200){res.resume();reject(new Error("JMS_HTTP_FAILED"));return;}
      let bytes=0;const chunks=[];
      res.on("data",chunk=>{bytes+=chunk.length;if(bytes>65536){res.destroy();reject(new Error("JMS_RESPONSE_TOO_LARGE"));}else chunks.push(chunk);});
      res.on("end",()=>resolve(Buffer.concat(chunks).toString()));res.on("error",()=>reject(new Error("JMS_QUERY_FAILED")));
    });
    const timer=setTimeout(()=>req.destroy(new Error("JMS_QUERY_TIMEOUT")),10000);
    req.on("close",()=>clearTimeout(timer));req.on("error",()=>reject(new Error("JMS_QUERY_FAILED")));
  });
  let parsed;try {parsed=JSON.parse(body);}catch {fail("JMS 流量查询返回了无效数据",502);}
  return parseJmsCounter(parsed);
}
const publicAccount = ({encrypted,...account}) => account;
export class JmsUsage {
  constructor(db,vault,fetcher=fetchJmsCounter,audit=async()=>{}) { Object.assign(this,{db,vault,fetcher,audit}); }
  async list() { return (await this.db.list("jmsAccounts")).map(publicAccount); }
  async save(body,actor) {
    const {url,serviceId}=parseJmsUrl(body.url,body.serviceId);
    const old=await this.db.get("jmsAccounts",serviceId);
    let info;try {info=await this.fetcher(url);}catch {fail("JMS 查询失败，请核对链接与服务 ID；原关联和数据已保留",502);}
    const next={id:serviceId,serviceId,provider:"JustMySocks",version:(old?.version || 0)+1,
      createdAt:old?.createdAt || now(),info,lastErrorAt:null,encrypted:this.vault.seal({url})};
    await this.db.tx(async t=>{
      const current=await t.get("jmsAccounts",serviceId);
      if((current?.version || 0)!==(old?.version || 0))fail("JMS 关联已变更，请重试",409);
      await t.put("jmsAccounts",serviceId,next);await this.audit(t,"关联 JMS 流量查询","service "+serviceId,actor);
    });
    return publicAccount(next);
  }
  async refresh(serviceId,actor) {
    const old=await this.db.get("jmsAccounts",serviceId);
    if(!old)fail("该 JMS 服务尚未关联查询链接",404);
    let info;
    try {info=await this.fetcher(this.vault.open(old.encrypted).url);}
    catch {
      await this.db.tx(async t=>{const current=await t.get("jmsAccounts",serviceId);if(current?.version===old.version){await t.put("jmsAccounts",serviceId,{...current,lastErrorAt:now(),version:current.version+1});await this.audit(t,"JMS 流量检测失败","service "+serviceId,actor);}});
      fail("JMS 流量检测失败，已保留上次数据",502);
    }
    const next={...old,info,lastErrorAt:null,version:old.version+1};
    await this.db.tx(async t=>{const current=await t.get("jmsAccounts",serviceId);if(current?.version!==old.version)fail("JMS 关联已变更，请重试",409);await t.put("jmsAccounts",serviceId,next);await this.audit(t,"检测 JMS 流量","service "+serviceId,actor);});
    return publicAccount(next);
  }
  async refreshServices(ids,actor,{dueOnly=false,interval=30}={}) {
    const accounts=await this.list(),results=[];
    for(const serviceId of [...new Set(ids)]) {
      const account=accounts.find(a=>a.serviceId===serviceId);if(!account)continue;
      if(dueOnly && Date.now()-Date.parse(account.info?.checkedAt || 0)<interval*60000)continue;
      try {await this.refresh(serviceId,actor);results.push({serviceId,ok:true});}catch {results.push({serviceId,ok:false});}
    }
    return results;
  }
}

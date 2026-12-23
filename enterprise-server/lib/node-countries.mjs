import dns from "node:dns/promises";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { Reader } from "mmdb-lib";
import { hash } from "./security.mjs";
import { isPublicIp } from "./subscriptions.mjs";
import { publicAddresses } from "./public-dns.mjs";

let database;
export function ipCountry(ip) {
  if(!isIP(ip)||!isPublicIp(ip))return null;
  try {database??=new Reader(readFileSync(new URL("./geo-data/dbip-country.mmdb",import.meta.url)));const code=database.get(ip)?.country_code;return /^[A-Z]{2}$/.test(code||"")?code:null;}catch{return null;}
}
export const countryFlag = code => /^[A-Z]{2}$/.test(code||"") ? [...code].map(c=>String.fromCodePoint(127397+c.charCodeAt(0))).join("") : "🌐";
export const serverHost = server => String(server||"").toLowerCase().replace(/^\[|\]$/g,"").replace(/\.$/,"");

export class NodeCountries {
  constructor(db,{resolve=dns.lookup,locate=ipCountry,resolvePublic=publicAddresses}={}){Object.assign(this,{db,resolve,locate,resolvePublic});this.pending=new Map();}
  async ensure(nodes,{timeout=6000}={}) {
    // Country labels must never prevent an authorized employee connecting.
    // A late DNS response can still populate the next policy's cache.
    let timer;
    try { await Promise.race([this.refresh(nodes).catch(()=>{}),new Promise(resolve=>{timer=setTimeout(resolve,timeout);})]); }
    finally { clearTimeout(timer); }
  }
  async refresh(nodes,{force=false}={}) {
    // Literal IPs are looked up directly in memory by countries(). Do not add
    // network/database work to every policy request for those common nodes.
    const hosts=[...new Set(nodes.map(n=>serverHost(n.server||n.outbound?.server)).filter(h=>h&&!isIP(h)))];
    if(!hosts.length)return {checked:0,updated:0};
    const cache=new Map((await this.db.list("nodeCountries")).map(r=>[r.host,r]));
    const due=hosts.filter(h=>force||!cache.has(h)||cache.get(h).lookupVersion!==2||Date.parse(cache.get(h).expiresAt)<=Date.now());let index=0;
    const records=[],owned=[];
    try {await Promise.all(Array.from({length:Math.min(8,due.length)},async()=>{
      while(index<due.length){const host=due[index++];if(this.pending.has(host)){await this.pending.get(host);continue;}
        const work=(async()=>{let addresses=[],source="system";
        try {if(isIP(host))addresses=[{address:host}];else {let timer;try{addresses=await Promise.race([this.resolve(host,{all:true,verbatim:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("DNS_TIMEOUT")),2000);})]);}finally{clearTimeout(timer);}}}catch{}
        addresses=addresses.filter(a=>isIP(a.address)&&isPublicIp(a.address));
        if(!addresses.length&&!isIP(host)){try{addresses=await this.resolvePublic(host);source="public-dns";}catch{}}
        const ips=[...new Set(addresses.map(a=>a.address).filter(ip=>isIP(ip)&&isPublicIp(ip)))].sort((a,b)=>isIP(a)-isIP(b));
        const ipCountries=ips.map(ip=>({ip,countryCode:this.locate(ip)}));
        const selected=ipCountries.find(row=>row.countryCode),code=selected?.countryCode||null;
        const record={id:hash(host),host,countryCode:code,countryIp:selected?.ip||null,ipCountries,ips,source,lookupVersion:2,checkedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+(code?3600:300)*1000).toISOString()};
        return record;
        })();this.pending.set(host,work);owned.push(host);records.push(await work);
      }
    }));
      // One bulk write avoids dozens of cross-region transactions holding up
      // unrelated authorization/admin reads during a cold cache refresh.
      if(records.length)await this.db.tx(t=>t.putMany("nodeCountries",records));
      return {checked:due.length,updated:records.length};
    } finally {for(const host of owned)this.pending.delete(host);}
  }
  async countries(t,nodes) {
    const cache=new Map((await t.list("nodeCountries")).map(r=>[r.host,r]));
    return new Map(nodes.map(n=>{const host=serverHost(n.server||n.outbound?.server),record=cache.get(host);const countryCode=isIP(host)?this.locate(host):record?.countryCode||null;return[n.id,countryCode];}));
  }
}

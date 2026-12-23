import dns from "node:dns/promises";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { Reader } from "mmdb-lib";
import { hash } from "./security.mjs";
import { isPublicIp } from "./subscriptions.mjs";

let database;
export function ipCountry(ip) {
  if(!isIP(ip)||!isPublicIp(ip))return null;
  try {database??=new Reader(readFileSync(new URL("./geo-data/dbip-country.mmdb",import.meta.url)));const code=database.get(ip)?.country_code;return /^[A-Z]{2}$/.test(code||"")?code:null;}catch{return null;}
}
export const countryFlag = code => /^[A-Z]{2}$/.test(code||"") ? [...code].map(c=>String.fromCodePoint(127397+c.charCodeAt(0))).join("") : "🌐";
export const serverHost = server => String(server||"").toLowerCase().replace(/^\[|\]$/g,"").replace(/\.$/,"");

export class NodeCountries {
  constructor(db,{resolve=dns.lookup,locate=ipCountry}={}){Object.assign(this,{db,resolve,locate});}
  async refresh(nodes,{force=false}={}) {
    const cache=new Map((await this.db.list("nodeCountries")).map(r=>[r.host,r]));
    const hosts=[...new Set(nodes.map(n=>serverHost(n.server||n.outbound?.server)).filter(Boolean))];
    const due=hosts.filter(h=>force||!cache.has(h)||Date.parse(cache.get(h).expiresAt)<=Date.now());let index=0,updated=0;
    await Promise.all(Array.from({length:Math.min(8,due.length)},async()=>{
      while(index<due.length){const host=due[index++];let addresses=[];
        try {if(isIP(host))addresses=[{address:host}];else {let timer;try{addresses=await Promise.race([this.resolve(host,{all:true,verbatim:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("DNS_TIMEOUT")),2000);})]);}finally{clearTimeout(timer);}}}catch{}
        const ips=[...new Set(addresses.map(a=>a.address))];
        const codes=ips.map(ip=>this.locate(ip));
        const code=codes.length&&codes.every(c=>c&&c===codes[0])?codes[0]:null;
        const record={id:hash(host),host,countryCode:code,ips,checkedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+(code?24:1)*3600000).toISOString()};
        await this.db.tx(t=>t.put("nodeCountries",record.id,record));updated++;
      }
    }));return {checked:due.length,updated};
  }
  async countries(t,nodes) {
    const cache=new Map((await t.list("nodeCountries")).map(r=>[r.host,r]));
    return new Map(nodes.map(n=>{const host=serverHost(n.server||n.outbound?.server),record=cache.get(host);const countryCode=isIP(host)?this.locate(host):record?.countryCode||null;return[n.id,countryCode];}));
  }
}

import { createHash } from "node:crypto";
import { id, now } from "./security.mjs";
import { poolNodes } from "./resource-selection.mjs";

export async function snapshotPools(t,vault) {
  const resources=await t.list("resources");
  return (await t.list("pools")).map(p=>({...p,nodes:poolNodes(p,resources,vault)}));
}
const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x==="object" ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])) : x;
export const snapshotDigest = x => createHash("sha256").update(JSON.stringify(canonical(x))).digest("hex");
export async function autoDeliver(t,vault,audit,actor) {
  if ((await t.get("settings","main"))?.autoSync!==true) return null;
  const snapshot=await snapshotPools(t,vault),releases=(await t.list("releases")).sort((a,b)=>b.revision-a.revision),latest=releases[0];
  if (latest && snapshotDigest(vault.open(latest.encrypted))===snapshotDigest(snapshot)) return null;
  const revision=(latest?.revision||0)+1,record={id:id(),revision,note:"资源池自动同步",automatic:true,time:now(),actor,encrypted:vault.seal(snapshot)};
  await t.put("releases",record.id,record);await audit(t,"自动同步配置",`v${revision}`,actor);return record;
}

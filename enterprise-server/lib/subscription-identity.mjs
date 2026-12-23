// Track the provider's existing logical routes across credential/port rotations.
// Ambiguous aliases and newly introduced routes never inherit a checked node ID.
const payload = n => { const { tag, ...rest } = n.outbound; return JSON.stringify(rest); };
const alias = n => `${n.protocol}\n${n.name.replace(/^(JMS-\d+@[^:]+):\d+$/i, "$1")}`;
export function reconcileNodes(previous, incoming) {
  const used = new Set(), result = incoming.map(n => ({ ...n }));
  for (const key of [n => n.id, payload, alias]) {
    const oldMap = new Map(), newMap = new Map();
    for (const n of previous) if (!used.has(n.id)) {const k=key(n);oldMap.set(k,[...(oldMap.get(k)||[]),n]);}
    for (let i=0;i<result.length;i++) if (!result[i]._matched) {const k=key(result[i]);newMap.set(k,[...(newMap.get(k)||[]),i]);}
    for (const [k,indices] of newMap) if (indices.length===1 && oldMap.get(k)?.length===1) {
      const old=oldMap.get(k)[0],i=indices[0];result[i]={...result[i],id:old.id,_matched:true};used.add(old.id);
    }
  }
  // A pathological provider swap must not create colliding persistent IDs.
  if (new Set(result.map(n=>n.id)).size!==result.length) throw new Error("订阅线路身份存在冲突，已保留上次配置");
  return result.map(({_matched,...n})=>n);
}

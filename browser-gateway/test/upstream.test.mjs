import test from "node:test";
import assert from "node:assert/strict";
import { CoreManager, pinUpstream } from "../lib/core.mjs";
test("purchased upstream endpoints cannot dial private/metadata addresses",async () => {
  for (const server of ["127.0.0.1","10.0.0.1","169.254.169.254","metadata.google.internal","::1","0x7f000001"]) {
    await assert.rejects(pinUpstream({id:"bad",outbound:{type:"http",server,server_port:80}}));
  }
});
test("upstream pinning preserves TLS SNI and WebSocket virtual host without mutating snapshot",async () => {
  const original = {id:"valid",outbound:{type:"vless",server:"edge.example.com",server_port:443,tls:{enabled:true},transport:{type:"ws",path:"/proxy"}}};
  const pinned = await pinUpstream(original,async host => {assert.equal(host,"edge.example.com");return "8.8.8.8"});
  assert.equal(pinned.outbound.server,"8.8.8.8");assert.equal(pinned.outbound.tls.server_name,"edge.example.com");assert.equal(pinned.outbound.transport.headers.Host,"edge.example.com");
  assert.equal(original.outbound.server,"edge.example.com");assert.equal(original.outbound.tls.server_name,undefined);
  const custom = structuredClone(original);custom.outbound.tls.server_name="sni.example.com";custom.outbound.transport.headers={host:"cdn.example.com"};
  const other = await pinUpstream(custom,async()=>"8.8.4.4");assert.equal(other.outbound.tls.server_name,"sni.example.com");assert.deepEqual(other.outbound.transport.headers,{host:"cdn.example.com"});
});
test("a private purchased upstream is excluded before any core command is executed",async t => {
  const core=new CoreManager({binary:"must-not-execute"});t.after(()=>core.stop());
  const candidate=await core.prepare(new Map([["bad",{id:"bad",outbound:{type:"http",server:"169.254.169.254",server_port:80}}]]));
  assert.equal(candidate.run,null);assert.ok(candidate.excludedNodeIds.has("bad"));
});

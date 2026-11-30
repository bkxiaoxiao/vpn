import test from "node:test";
import assert from "node:assert/strict";
import {chromeProxy,chromeProxyIssue} from "../lib/chrome-proxy.mjs";
const proxy=(extra={})=>({type:"http",server:"proxy.example.com",server_port:443,...extra});
test("Chrome direct mapping supports ordinary HTTP/HTTPS credentials and anonymous SOCKS versions",()=>{
  assert.deepEqual(chromeProxy(proxy()),{scheme:"http",host:"proxy.example.com",port:443});
  assert.deepEqual(chromeProxy(proxy({username:"user",password:"secret",tls:{enabled:true,server_name:"proxy.example.com",insecure:false}})),{scheme:"https",host:"proxy.example.com",port:443,username:"user",password:"secret"});
  for(const version of [undefined,"5",5])assert.equal(chromeProxy(proxy({type:"socks",version})).scheme,"socks5");
  for(const version of ["4",4])assert.equal(chromeProxy(proxy({type:"socks",version})).scheme,"socks4");
  assert.equal(chromeProxy(proxy({server:"[2001:4860:4860::8888]"})).host,"2001:4860:4860::8888");
});
test("Chrome direct rejects protocol conversion, SOCKS authentication and custom TLS without downgrades",()=>{
  for(const type of ["shadowsocks","vless","vmess","trojan","tuic","hysteria2"])assert.ok(chromeProxyIssue(proxy({type})));
  for(const extra of [{username:"user"},{password:"secret"},{version:"4a"},{tls:{enabled:true}},{network:"udp"}])assert.ok(chromeProxyIssue(proxy({type:"socks",...extra})));
  for(const tls of [{enabled:true,insecure:true},{enabled:true,disable_sni:true},{enabled:true,server_name:"different.example.com"},{enabled:true,utls:{enabled:true}},{enabled:true,alpn:["h2"]},{enabled:true,certificate_path:"/private/file"},{enabled:true,reality:{enabled:true}}])assert.ok(chromeProxyIssue(proxy({tls})));
  for(const extra of [{transport:{type:"ws"}},{detour:"other"},{path:"/tunnel"},{headers:{Host:"other.example.com"}},{server:"evil;return DIRECT"},{password:"secret\r\nInjected: value"},{username:"user:other"},{tls:[]},{tls:"true"},{tls:{enabled:"false"}},{version:"3"}])assert.ok(chromeProxyIssue(proxy(extra)));
});

package cn.wlkey.relay;

import org.json.*;
import java.net.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import android.util.Base64;

final class EnterpriseAPI {
    static final String DEFAULT_SERVER = "https://vpn-243359801139.asia-east1.run.app";
    final String base;
    static final class Failure extends IOException {
        final int status;
        Failure(String message, int status) { super(message); this.status=status; }
        boolean endsSession() { return status==401 || status==403 && !getMessage().equals("没有获授权的已发布节点"); }
    }
    EnterpriseAPI(String address) throws Exception {
        URI u = new URI(address.trim());
        if (!"https".equals(u.getScheme()) || u.getHost()==null || u.getUserInfo()!=null || u.getQuery()!=null || u.getFragment()!=null || !List.of("", "/").contains(u.getPath())) throw new IOException("请输入有效的 HTTPS 企业服务地址");
        base=address.trim().replaceAll("/+$", "");
    }
    JSONObject request(String path, String method, String token, JSONObject body) throws Exception {
        HttpURLConnection c=(HttpURLConnection)new URL(base+path).openConnection(Proxy.NO_PROXY);
        c.setRequestProperty("X-Relay-Route-Presentation","flags-v1"); c.setInstanceFollowRedirects(false); c.setConnectTimeout(15000); c.setReadTimeout(20000); c.setRequestMethod(method);
        if(token!=null)c.setRequestProperty("Authorization", "Bearer "+token);
        try {
            if(body!=null) { c.setDoOutput(true); c.setRequestProperty("Content-Type","application/json"); try(var out=c.getOutputStream()){out.write(body.toString().getBytes(StandardCharsets.UTF_8));} }
            int status=c.getResponseCode(); InputStream in=status<400?c.getInputStream():c.getErrorStream();
            String s=in==null?"{}":read(in);
            JSONObject result=s.isBlank()?new JSONObject():new JSONObject(s);
            if(status<200||status>=300) throw new Failure(result.optString("error","服务请求失败（"+status+"）"),status);
            return result;
        } finally {c.disconnect();}
    }
    JSONObject start(String challenge,String installation) throws Exception {
        JSONObject r=request("/api/desktop/auth/start","POST",null,new JSONObject().put("challenge",challenge).put("installationId",installation).put("platform","Android").put("deviceName",android.os.Build.MANUFACTURER+" "+android.os.Build.MODEL));
        URI u=new URI(r.getString("authorizationURL")); URI origin=new URI(base);
        if(!Objects.equals(u.getScheme(),origin.getScheme())||!Objects.equals(u.getHost(),origin.getHost())||u.getPort()!=origin.getPort()||!u.getPath().equals("/auth/desktop/start")) throw new IOException("登录地址与企业服务不匹配");
        return r;
    }
    JSONObject exchange(String ticket,String verifier,String transaction) throws Exception {
        JSONObject r=request("/api/desktop/auth/exchange","POST",null,new JSONObject().put("ticket",ticket).put("verifier",verifier).put("transactionId",transaction));
        if(!r.getString("authentication").equals("feishu")||Policy.date(r.getString("expiresAt"))<=System.currentTimeMillis())throw new IOException("飞书凭证无效"); return r;
    }
    JSONObject renew(String token) throws Exception { return request("/api/client/session/renew","POST",token,new JSONObject()); }
    Policy policy(String token) throws Exception { return new Policy(request("/api/client/policy","GET",token,null)); }
    void ack(String token,Policy p,String stage) throws Exception {request("/api/client/ack","POST",token,new JSONObject().put("revision",p.revision).put("stage",stage));}
    static String random() { byte[] b=new byte[32];new SecureRandom().nextBytes(b); return Base64.encodeToString(b,Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING); }
    static String challenge(String v)throws Exception{return Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(v.getBytes(StandardCharsets.US_ASCII)),Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING);}
    static String read(InputStream input)throws IOException {try(input;var out=new ByteArrayOutputStream()){byte[] b=new byte[8192];int n;while((n=input.read(b))!=-1){if(out.size()+n>4*1024*1024)throw new IOException("服务响应过大");out.write(b,0,n);}return out.toString("UTF-8");}}
}

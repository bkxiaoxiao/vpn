package cn.wlkey.relay;

import org.json.*;
import java.io.IOException;
import java.time.Instant;
import java.util.*;

final class Policy {
    record Pool(String id,String name,List<String> routes){ @Override public String toString(){return name;} }
    final int revision; final long expires; final JSONObject config; final List<String> routes; final List<Pool> pools;
    final String metering;
    record Presentation(String name,String country,boolean available){}
    final Map<String,Presentation> presentation;
    static long date(String s){return Instant.parse(s).toEpochMilli();}
    Policy(JSONObject j) throws Exception {
        if(!j.getString("authentication").equals("feishu"))throw new IOException("必须通过飞书登录");
        revision=j.getInt("revision"); expires=date(j.getString("expiresAt"));
        if(expires<=System.currentTimeMillis())throw new IOException("配置授权已到期");
        config=j.getJSONObject("config"); metering=j.optString("metering","unmetered");
        var r=new ArrayList<String>(); var allTags=new HashSet<String>(); JSONArray outs=config.getJSONArray("outbounds");
        for(int i=0;i<outs.length();i++){JSONObject o=outs.getJSONObject(i);String tag=o.getString("tag"); if(!allTags.add(tag))throw new IOException("线路标识重复"); if(!List.of("selector","direct","block").contains(o.getString("type")))r.add(tag);}
        if(r.isEmpty())throw new IOException("管理员尚未分配可用线路"); routes=List.copyOf(r);
        var p=new ArrayList<Pool>(); var ids=new HashSet<String>(); var covered=new HashSet<String>(); JSONArray ps=j.getJSONArray("resourcePools");
        for(int i=0;i<ps.length();i++){JSONObject x=ps.getJSONObject(i);var members=new ArrayList<String>();JSONArray m=x.getJSONArray("routes"); for(int k=0;k<m.length();k++)members.add(m.getString(k)); String id=x.getString("id"),name=x.getString("name");
            if(id.isBlank()||name.isBlank()||!ids.add(id)||members.isEmpty()||new HashSet<>(members).size()!=members.size()||!routes.containsAll(members))throw new IOException("资源池包含无效或未授权线路"); covered.addAll(members);p.add(new Pool(id,name,List.copyOf(members)));}
        if(!covered.equals(new HashSet<>(routes)))throw new IOException("资源池线路不完整"); pools=List.copyOf(p);
        var display=new LinkedHashMap<String,Presentation>();JSONArray meta=j.optJSONArray("routeMetadata");
        if(meta!=null)for(int i=0;i<meta.length();i++){var row=meta.getJSONObject(i);String tag=row.getString("tag"),country=row.optString("countryCode",null);if(!routes.contains(tag)||display.containsKey(tag)||country!=null&&!country.matches("[A-Z]{2}"))throw new IOException("线路图标信息无效");display.put(tag,new Presentation(row.getString("name"),country,row.getBoolean("quotaAvailable")));}
        presentation=Map.copyOf(display);
    }
    String coreConfig(String selected,String selector,String secret,int port,String controlHost) throws Exception {
        if(!routes.contains(selected)||expires<=System.currentTimeMillis())throw new IOException("所选线路未授权或已过期");
        JSONArray outs=new JSONArray(config.getJSONArray("outbounds").toString()); String direct=selector+"-direct";
        outs.put(new JSONObject().put("type","selector").put("tag",selector).put("outbounds",new JSONArray(routes)).put("default",selected).put("interrupt_exist_connections",true));
        outs.put(new JSONObject().put("type","direct").put("tag",direct));
        JSONArray rules=new JSONArray().put(new JSONObject().put("action","sniff")).put(new JSONObject().put("protocol","dns").put("action","hijack-dns"));
        rules.put(new JSONObject().put("domain",new JSONArray().put(controlHost)).put("outbound",direct));
        JSONObject dns=new JSONObject().put("servers",new JSONArray().put(new JSONObject().put("type","udp").put("tag","bootstrap").put("server","223.5.5.5").put("detour",direct)).put(new JSONObject().put("type","https").put("tag","remote").put("server","1.1.1.1").put("detour",selector))).put("final","remote").put("strategy","prefer_ipv4");
        return new JSONObject().put("log",new JSONObject().put("disabled",true)).put("dns",dns)
            .put("inbounds",new JSONArray().put(new JSONObject().put("type","tun").put("tag","relay-tun").put("address",new JSONArray().put("172.19.0.1/30").put("fdfe:dcba:9876::1/126")).put("mtu",1500).put("auto_route",true).put("stack","gvisor")))
            .put("outbounds",outs).put("route",new JSONObject().put("rules",rules).put("final",selector).put("auto_detect_interface",true).put("default_domain_resolver","bootstrap"))
            .put("experimental",new JSONObject().put("clash_api",new JSONObject().put("external_controller","127.0.0.1:"+port).put("secret",secret))).toString();
    }
}

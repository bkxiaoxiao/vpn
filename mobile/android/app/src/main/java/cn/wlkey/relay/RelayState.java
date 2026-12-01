package cn.wlkey.relay;

import java.util.*;
import java.util.concurrent.*;

// Credentials live only in this app process. Process death requires real Feishu login again.
final class RelayState {
    static final ExecutorService io=Executors.newSingleThreadExecutor();
    static volatile EnterpriseAPI api; static volatile String token,name="未登录",message="使用企业飞书账号登录后同步配置。",route="",pool="";
    static volatile long sessionExpires; static volatile Policy policy; static volatile boolean connected,busy;
    static volatile String appMode="all"; static final Set<String> apps=new HashSet<>();
    static final Map<String,String> delays=new ConcurrentHashMap<>(); static volatile long measuredAt;
    static void selectDefaults(){if(policy==null)return;Policy.Pool p=policy.pools.stream().filter(x->x.id().equals(pool)).findFirst().orElse(policy.pools.get(0));pool=p.id(); if(!p.routes().contains(route))route=p.routes().get(0);}
    static void clear(){token=null;policy=null;sessionExpires=0;name="未登录";route="";pool="";delays.clear();connected=false;}
}

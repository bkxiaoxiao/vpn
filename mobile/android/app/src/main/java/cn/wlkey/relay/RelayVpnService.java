package cn.wlkey.relay;

import android.app.*;
import android.app.Notification;
import android.content.*;
import android.net.*;
import android.os.*;
import io.nekohasekai.libbox.*;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public final class RelayVpnService extends VpnService implements PlatformInterface, CommandServerHandler {
    private CommandServer core; private ParcelFileDescriptor tun; private CoreController controller;
    private ConnectivityManager.NetworkCallback callback; private volatile InterfaceUpdateListener listener;
    private final ScheduledExecutorService clock=Executors.newSingleThreadScheduledExecutor();
    private long syncedAt; private volatile boolean closed;
    private final ExecutorService probes=Executors.newFixedThreadPool(3);
    private final java.util.concurrent.atomic.AtomicInteger probeGeneration=new java.util.concurrent.atomic.AtomicInteger();
    static volatile RelayVpnService active;
    private ConnectivityManager connectivity(){return (ConnectivityManager)getSystemService(CONNECTIVITY_SERVICE);}
    public void onCreate(){super.onCreate();active=this;clock.scheduleWithFixedDelay(()->RelayState.io.execute(this::maintain),30,30,TimeUnit.SECONDS);}
    public int onStartCommand(Intent intent,int flags,int id){
        NotificationManager n=(NotificationManager)getSystemService(NOTIFICATION_SERVICE);n.createNotificationChannel(new NotificationChannel("vpn","企业 VPN 连接",NotificationManager.IMPORTANCE_LOW));
        var open=PendingIntent.getActivity(this,0,new Intent(this,MainActivity.class),PendingIntent.FLAG_IMMUTABLE);
        var stop=PendingIntent.getService(this,1,new Intent(this,RelayVpnService.class).setAction("stop"),PendingIntent.FLAG_IMMUTABLE);
        startForeground(1,new Notification.Builder(this,"vpn").setSmallIcon(cn.wlkey.relay.R.drawable.relay_icon).setContentTitle("Relay 企业连接").setContentText("飞书认证 · 后台保持连接").setContentIntent(open).addAction(new Notification.Action.Builder(null,"断开连接",stop).build()).setOngoing(true).build());
        RelayState.io.execute(()->{if(intent==null||"stop".equals(intent.getAction()))stopConnection("连接已断开，登录仍保留");else connect();});return START_NOT_STICKY;
    }
    private void connect(){
        if(RelayState.connected)return;
        RelayState.busy=true;RelayState.message="正在校验飞书授权并建立连接…";
        try{
            if(RelayState.token==null)throw new Exception("请先通过飞书登录");
            JSONObject session=RelayState.api.renew(RelayState.token);RelayState.sessionExpires=Policy.date(session.getString("expiresAt"));
            Policy p=RelayState.api.policy(RelayState.token);RelayState.policy=p;RelayState.selectDefaults();
            int port;try(ServerSocket s=new ServerSocket(0,0,java.net.InetAddress.getLoopbackAddress())){port=s.getLocalPort();}
            controller=new CoreController(port,EnterpriseAPI.random(),"relay-"+UUID.randomUUID());
            String config=p.coreConfig(RelayState.route,controller.selector,controller.secret,port,new java.net.URI(RelayState.api.base).getHost());
            SetupOptions o=new SetupOptions();o.setBasePath(getFilesDir().getPath());o.setWorkingPath(getFilesDir().getPath());o.setTempPath(getCacheDir().getPath());o.setFixAndroidStack(true);Libbox.setup(o);
            Libbox.checkConfig(config);RelayState.api.ack(RelayState.token,p,"validated");
            core=Libbox.newCommandServer(this,this);core.start();core.startOrReloadService(config,new OverrideOptions());controller.select(RelayState.route);
            RelayState.connected=true;syncedAt=System.currentTimeMillis();RelayState.message="已连接。切换应用或锁屏后保持连接。";
            try{RelayState.api.ack(RelayState.token,p,"applied");}catch(Exception ignored){}
            measure();
        }catch(Exception e){handleFailure(e);stopConnection(RelayState.message);}finally{RelayState.busy=false;}
    }
    private void handleFailure(Exception e){RelayState.message=e.getMessage()==null?"连接操作失败，请重试":e.getMessage();if(e instanceof EnterpriseAPI.Failure f&&f.endsSession())RelayState.clear();}
    private void maintain(){
        if(!RelayState.connected||closed)return;
        try{
            JSONObject s=RelayState.api.renew(RelayState.token);RelayState.sessionExpires=Policy.date(s.getString("expiresAt"));
            if(System.currentTimeMillis()-syncedAt>300000)sync();
            if(System.currentTimeMillis()-RelayState.measuredAt>3600000)measure();
        }catch(Exception e){handleFailure(e);if(e instanceof EnterpriseAPI.Failure f&&(f.endsSession()||f.status==409||f.status==403))stopConnection(RelayState.message);}
        if(RelayState.connected&&(RelayState.policy.expires<=System.currentTimeMillis()||RelayState.sessionExpires<=System.currentTimeMillis()))stopConnection("授权校验已到期，已断开；请检查网络后重试。");
    }
    void sync()throws Exception{
        Policy p=RelayState.api.policy(RelayState.token),old=RelayState.policy;
        Policy.Pool nextPool=p.pools.stream().filter(x->x.id().equals(RelayState.pool)).findFirst().orElse(p.pools.get(0));
        String nextRoute=nextPool.routes().contains(RelayState.route)?RelayState.route:nextPool.routes().get(0);
        if(old==null||!old.config.toString().equals(p.config.toString())||!old.routes.equals(p.routes)){
            try{
                String config=p.coreConfig(nextRoute,controller.selector,controller.secret,controller.port,new java.net.URI(RelayState.api.base).getHost());Libbox.checkConfig(config);probeGeneration.incrementAndGet();core.startOrReloadService(config,new OverrideOptions());controller.select(nextRoute);RelayState.delays.clear();
            }catch(Exception e){stopConnection("新配置无法应用，连接已停止；登录仍保留。");throw e;}
        }
        RelayState.policy=p;RelayState.pool=nextPool.id();RelayState.route=nextRoute;
        syncedAt=System.currentTimeMillis();RelayState.api.ack(RelayState.token,p,"applied");RelayState.message="配置 v"+p.revision+" 已同步";
    }
    void select(String route)throws Exception{
        if(!RelayState.connected||RelayState.policy.expires<=System.currentTimeMillis()||!RelayState.policy.routes.contains(route))throw new Exception("线路未授权或配置已过期");
        controller.select(route);RelayState.route=route;RelayState.message="已切换线路";
    }
    void measure(){
        if(!RelayState.connected||RelayState.policy==null)return;RelayState.message="正在检测当前资源池线路延迟…";
        Policy.Pool pool=RelayState.policy.pools.stream().filter(p->p.id().equals(RelayState.pool)).findFirst().orElse(RelayState.policy.pools.get(0));
        int generation=probeGeneration.incrementAndGet();var remaining=new java.util.concurrent.atomic.AtomicInteger(pool.routes().size());CoreController current=controller;
        RelayState.measuredAt=System.currentTimeMillis();
        for(String route:pool.routes())probes.execute(()->{if(!RelayState.connected||closed||probeGeneration.get()!=generation)return;String value=current.delay(route);if(!RelayState.connected||closed||probeGeneration.get()!=generation)return;RelayState.delays.put(route,value);if(remaining.decrementAndGet()==0)RelayState.message="当前资源池测速完成 · 每小时更新";});
    }
    private void stopConnection(String message){closeCore();RelayState.connected=false;RelayState.message=message;stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();}
    private void closeCore(){probeGeneration.incrementAndGet();if(core!=null){try{core.closeService();core.close();}catch(Exception ignored){}core=null;}if(tun!=null){try{tun.close();}catch(Exception ignored){}tun=null;}}
    public void onRevoke(){RelayState.io.execute(()->stopConnection("系统 VPN 权限已撤销"));}
    public void onDestroy(){closed=true;clock.shutdownNow();probes.shutdownNow();RelayState.io.execute(this::closeCore);if(active==this)active=null;RelayState.connected=false;super.onDestroy();}
    public void serviceStop(){RelayState.io.execute(()->stopConnection("连接已结束"));}
    public void serviceReload(){RelayState.io.execute(()->{try{sync();}catch(Exception e){handleFailure(e);}});}
    public SystemProxyStatus getSystemProxyStatus(){return new SystemProxyStatus();}
    public void setSystemProxyEnabled(boolean enabled){} public void writeDebugMessage(String message){}
    public LocalDNSTransport localDNSTransport(){return null;}
    public boolean usePlatformAutoDetectInterfaceControl(){return true;}
    public void autoDetectInterfaceControl(int fd)throws Exception{if(!protect(fd))throw new Exception("无法保护 VPN 上游套接字");}
    public int openTun(TunOptions options)throws Exception{
        if(prepare(this)!=null)throw new Exception("系统 VPN 授权尚未完成");
        Builder b=new Builder().setSession("Relay 企业连接").setMtu(options.getMTU()).setBlocking(false);
        var v4=options.getInet4Address();while(v4.hasNext()){var p=v4.next();b.addAddress(p.address(),p.prefix());}
        var v6=options.getInet6Address();while(v6.hasNext()){var p=v6.next();b.addAddress(p.address(),p.prefix());}
        b.addRoute("0.0.0.0",0).addRoute("::",0).addDnsServer(options.getDNSServerAddress().getValue());
        if("include".equals(RelayState.appMode)){
            if(RelayState.apps.isEmpty())throw new Exception("请选择至少一个代理应用");for(String pkg:RelayState.apps)if(!pkg.equals(getPackageName()))b.addAllowedApplication(pkg);
        }else{b.addDisallowedApplication(getPackageName());if("exclude".equals(RelayState.appMode))for(String pkg:RelayState.apps)if(!pkg.equals(getPackageName()))b.addDisallowedApplication(pkg);}
        if(Build.VERSION.SDK_INT>=29)b.setMetered(false);
        ParcelFileDescriptor previous=tun;tun=b.establish();if(previous!=null)previous.close();if(tun==null)throw new Exception("无法建立 VPN 隧道");return tun.getFd();
    }
    public boolean useProcFS(){return Build.VERSION.SDK_INT<29;}
    public ConnectionOwner findConnectionOwner(int protocol,String source,int sourcePort,String destination,int destinationPort)throws Exception{
        if(Build.VERSION.SDK_INT<29)throw new Exception("此系统不支持进程查询");
        int uid=connectivity().getConnectionOwnerUid(protocol,new InetSocketAddress(source,sourcePort),new InetSocketAddress(destination,destinationPort));
        if(uid<0)throw new Exception("应用身份不可用");var owner=new ConnectionOwner();owner.setUserId(uid);return owner;
    }
    private void updateNetwork(){
        InterfaceUpdateListener l=listener;if(l==null)return;
        for(Network n:connectivity().getAllNetworks()){var cap=connectivity().getNetworkCapabilities(n);var link=connectivity().getLinkProperties(n);if(cap==null||link==null||!cap.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)||!cap.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET))continue;
            try{var nic=java.net.NetworkInterface.getByName(link.getInterfaceName());if(nic!=null){l.updateDefaultInterface(nic.getName(),nic.getIndex(),!cap.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),false);setUnderlyingNetworks(new Network[]{n});return;}}catch(Exception ignored){}
        }l.updateDefaultInterface("",-1,false,false);
    }
    public void startDefaultInterfaceMonitor(InterfaceUpdateListener l){listener=l;callback=new ConnectivityManager.NetworkCallback(){public void onAvailable(Network n){updateNetwork();}public void onLost(Network n){updateNetwork();}public void onCapabilitiesChanged(Network n,NetworkCapabilities c){updateNetwork();}public void onLinkPropertiesChanged(Network n,LinkProperties p){updateNetwork();}};connectivity().registerNetworkCallback(new NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(),callback);updateNetwork();}
    public void closeDefaultInterfaceMonitor(InterfaceUpdateListener l){listener=null;if(callback!=null){try{connectivity().unregisterNetworkCallback(callback);}catch(Exception ignored){}callback=null;}}
    public NetworkInterfaceIterator getInterfaces()throws Exception{
        var list=new ArrayList<io.nekohasekai.libbox.NetworkInterface>();
        for(Network n:connectivity().getAllNetworks()){var cap=connectivity().getNetworkCapabilities(n);var link=connectivity().getLinkProperties(n);if(cap==null||link==null)continue;var nic=java.net.NetworkInterface.getByName(link.getInterfaceName());if(nic==null)continue;
            var it=new io.nekohasekai.libbox.NetworkInterface();it.setName(nic.getName());it.setIndex(nic.getIndex());it.setMTU(nic.getMTU());it.setFlags(nic.isUp()?65:0);it.setType(cap.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)?Libbox.InterfaceTypeWIFI:cap.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)?Libbox.InterfaceTypeCellular:Libbox.InterfaceTypeOther);
            it.setAddresses(strings(link.getLinkAddresses().stream().map(Object::toString).toList()));it.setDNSServer(strings(link.getDnsServers().stream().map(java.net.InetAddress::getHostAddress).toList()));it.setMetered(!cap.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED));list.add(it);
        }
        var iterator=list.iterator();return new NetworkInterfaceIterator(){public boolean hasNext(){return iterator.hasNext();}public io.nekohasekai.libbox.NetworkInterface next(){return iterator.next();}};
    }
    static StringIterator strings(List<String> values){var i=values.iterator();return new StringIterator(){public boolean hasNext(){return i.hasNext();}public String next(){return i.next();}public int len(){return values.size();}};}
    public boolean underNetworkExtension(){return false;} public boolean includeAllNetworks(){return false;}
    public WIFIState readWIFIState(){return null;} public StringIterator systemCertificates(){return null;}
    public void clearDNSCache(){} public void sendNotification(io.nekohasekai.libbox.Notification n){}
}

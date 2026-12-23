package cn.wlkey.relay;

import android.app.*;
import android.content.*;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.util.*;
import org.json.*;

public final class MainActivity extends Activity {
    private static String verifier,transaction;private static long loginUntil;
    private final Handler ui=new Handler(Looper.getMainLooper());
    private LinearLayout content;private String signature="";private boolean rendering;private EditText address;
    private final Runnable ticker=new Runnable(){public void run(){refresh();ui.postDelayed(this,800);}};
    int dp(int v){return (int)(v*getResources().getDisplayMetrics().density);}
    public void onCreate(Bundle b){super.onCreate(b);getWindow().setStatusBarColor(Color.rgb(245,248,245));
        var scroll=new ScrollView(this);content=new LinearLayout(this);content.setOrientation(LinearLayout.VERTICAL);content.setPadding(dp(24),dp(24),dp(24),dp(32));content.setBackgroundColor(Color.rgb(245,248,245));scroll.addView(content);setContentView(scroll);
        var prefs=getPreferences(0);RelayState.appMode=prefs.getString("appMode","all");RelayState.apps.addAll(prefs.getStringSet("apps",Set.of()));
        if(Build.VERSION.SDK_INT>=33)requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"},3);
        callback(getIntent());}
    public void onResume(){super.onResume();ui.post(ticker);}public void onPause(){ui.removeCallbacks(ticker);super.onPause();}
    protected void onNewIntent(Intent i){super.onNewIntent(i);setIntent(i);callback(i);}
    private TextView text(String s,int size,int color){var t=new TextView(this);t.setText(s);t.setTextSize(size);t.setTextColor(color);t.setPadding(0,dp(8),0,dp(8));return t;}
    private LinearLayout card(){var c=new LinearLayout(this);c.setOrientation(LinearLayout.VERTICAL);c.setPadding(dp(18),dp(16),dp(18),dp(16));var bg=new GradientDrawable();bg.setColor(Color.WHITE);bg.setCornerRadius(dp(20));c.setBackground(bg);var p=new LinearLayout.LayoutParams(-1,-2);p.setMargins(0,dp(16),0,0);content.addView(c,p);return c;}
    private void button(LinearLayout parent,String label,boolean enabled,Runnable action){var b=new Button(this);b.setText(label);b.setAllCaps(false);b.setTextSize(16);b.setEnabled(enabled);b.setOnClickListener(v->action.run());parent.addView(b,new LinearLayout.LayoutParams(-1,dp(52)));}
    private void refresh(){String now=RelayState.name+RelayState.message+RelayState.connected+RelayState.busy+RelayState.pool+RelayState.route+RelayState.delays.toString()+(RelayState.policy==null?"":RelayState.policy.revision+RelayState.policy.presentation.toString())+RelayState.appMode+RelayState.apps;
        if(now.equals(signature))return;signature=now;rendering=true;content.removeAllViews();int ink=Color.rgb(30,51,42),muted=Color.rgb(120,139,129);
        var logo=text("↗ relay",40,Color.rgb(32,116,88));logo.setTypeface(null,Typeface.BOLD);content.addView(logo);content.addView(text("企业专属连接 · Android",14,muted));
        var headline=text(RelayState.connected?"连接已就绪":RelayState.token==null?"安全连接，从身份开始。":"已通过飞书认证",27,ink);headline.setTypeface(null,Typeface.BOLD);content.addView(headline);
        content.addView(text("使用企业飞书身份，获取管理员分配的网络配置。",15,muted));
        var server=card();server.addView(text("企业服务地址",16,ink));address=new EditText(this);address.setSingleLine();address.setText(RelayState.api!=null?RelayState.api.base:getPreferences(0).getString("server",EnterpriseAPI.DEFAULT_SERVER));address.setTextSize(13);address.setInputType(17);address.setEnabled(RelayState.token==null&&!RelayState.busy);server.addView(address);
        server.addView(text("飞书账号："+RelayState.name,14,muted));
        if(RelayState.token==null)button(server,RelayState.busy?"正在等待飞书认证…":"通过飞书登录",!RelayState.busy,this::login);
        if(RelayState.busy&&RelayState.token==null)button(server,"取消登录",true,()->{verifier=null;transaction=null;RelayState.busy=false;RelayState.message="登录已取消，可重新发起。";});
        var routes=card();routes.addView(text("企业线路"+(RelayState.policy==null?"":" · 配置 v"+RelayState.policy.revision),18,ink));
        Policy p=RelayState.policy;
        if(p==null){routes.addView(text("登录后自动同步；仅展示已授权资源。",15,muted));}
        else{
            var pools=new Spinner(this);var adapter=new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,p.pools);pools.setAdapter(adapter);int pi=0;for(int i=0;i<p.pools.size();i++)if(p.pools.get(i).id().equals(RelayState.pool))pi=i;pools.setSelection(pi);routes.addView(text("资源池",14,muted));routes.addView(pools);
            Policy.Pool pool=p.pools.get(pi);var names=new ArrayList<String>();for(String r:pool.routes())names.add(r+" · "+RelayState.delays.getOrDefault(r,"未检测"));var rs=new Spinner(this);rs.setAdapter(new ArrayAdapter<String>(this,android.R.layout.simple_spinner_dropdown_item,pool.routes()){
                View row(int index){String key=pool.routes().get(index);var info=p.presentation.get(key);var line=new LinearLayout(MainActivity.this);line.setGravity(Gravity.CENTER_VERTICAL);line.setPadding(dp(8),dp(10),dp(8),dp(10));var image=new ImageView(MainActivity.this);String country=info==null||info.country()==null?"zz":info.country().toLowerCase(java.util.Locale.ROOT);boolean available=info!=null&&info.available();int asset=getResources().getIdentifier("flag_"+country+(available?"":"_gray"),"drawable",getPackageName());if(asset==0)asset=getResources().getIdentifier("flag_zz_gray","drawable",getPackageName());image.setImageResource(asset);line.addView(image,new LinearLayout.LayoutParams(dp(24),dp(16)));var label=new TextView(MainActivity.this);label.setPadding(dp(8),0,0,0);label.setTextSize(14);label.setText((info==null?key.split(" · ")[0].replace("🟢 ","").replace("🔴 ",""):info.name())+" · "+RelayState.delays.getOrDefault(key,"未检测"));line.addView(label);return line;}
                public View getView(int i,View v,ViewGroup parent){return row(i);}public View getDropDownView(int i,View v,ViewGroup parent){return row(i);}
            });rs.setSelection(Math.max(0,pool.routes().indexOf(RelayState.route)));routes.addView(text("选择线路",14,muted));routes.addView(rs);
            pools.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener(){public void onNothingSelected(AdapterView<?> a){}public void onItemSelected(AdapterView<?> a,View v,int pos,long id){if(rendering)return;var target=p.pools.get(pos);if(!target.id().equals(RelayState.pool))choose(target.id(),target.routes().get(0));}});
            rs.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener(){public void onNothingSelected(AdapterView<?> a){}public void onItemSelected(AdapterView<?> a,View v,int pos,long id){if(!rendering&&!pool.routes().get(pos).equals(RelayState.route))choose(pool.id(),pool.routes().get(pos));}});
            button(routes,"手动测速当前资源池",RelayState.connected&&!RelayState.busy,()->RelayState.io.execute(()->{if(RelayVpnService.active!=null)RelayVpnService.active.measure();}));
            routes.addView(text("首次连接后测速，每小时更新；切换线路立即生效。",13,muted));
            routes.addView(text(p.metering.equals("gateway")?"企业计量网关":"外购节点直连 · 不包含企业网关用量统计",13,muted));
        }
        var apps=card();apps.addView(text("应用分流",18,ink));apps.addView(text(RelayState.appMode.equals("all")?"全部应用":(RelayState.appMode.equals("include")?"仅代理":"排除")+RelayState.apps.size()+" 个应用",14,muted));button(apps,"选择本机应用…",!RelayState.connected&&!RelayState.busy,this::pickMode);apps.addView(text("断开连接后可修改。由 Android VPN 按应用接管流量。",13,muted));
        if(RelayState.token!=null){button(content,RelayState.connected?"断开连接":"连接",!RelayState.busy,()->{if(RelayState.connected)stopService(new Intent(this,RelayVpnService.class));else prepareVPN();});
            button(content,"同步配置",!RelayState.busy,()->work(()->{if(RelayState.connected&&RelayVpnService.active!=null)RelayVpnService.active.sync();else{RelayState.policy=RelayState.api.policy(RelayState.token);RelayState.selectDefaults();RelayState.message="配置已同步";}}));
            button(content,"退出账号",!RelayState.busy,()->work(()->{stopService(new Intent(this,RelayVpnService.class));String token=RelayState.token;RelayState.clear();try{RelayState.api.request("/api/client/logout","POST",token,new JSONObject());}catch(Exception ignored){}RelayState.message="已退出飞书账号。";}));}
        content.addView(text(RelayState.message,15,muted));content.addView(text("后台连接由系统 VPN 和常驻通知维护。退出账号或系统终止客户端后，需要重新登录。",12,muted));ui.post(()->rendering=false);
    }
    interface Work{void run()throws Exception;}
    private void work(Work action){RelayState.busy=true;RelayState.io.execute(()->{try{action.run();}catch(Exception e){RelayState.message=e.getMessage();if(e instanceof EnterpriseAPI.Failure f&&f.endsSession()){stopService(new Intent(this,RelayVpnService.class));RelayState.clear();}}finally{RelayState.busy=false;}});}
    private void login(){String s=address.getText().toString();RelayState.busy=true;RelayState.io.execute(()->{try{
        EnterpriseAPI api=new EnterpriseAPI(s);String installation=getPreferences(0).getString("installation",UUID.randomUUID().toString());getPreferences(0).edit().putString("installation",installation).putString("server",api.base).apply();
        String v=EnterpriseAPI.random();JSONObject r=api.start(EnterpriseAPI.challenge(v),installation);verifier=v;transaction=r.getString("transactionId");loginUntil=System.currentTimeMillis()+300000;RelayState.api=api;RelayState.message="请在浏览器中完成飞书登录；完成后返回 Relay。";
        runOnUiThread(()->{try{startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(r.optString("authorizationURL"))));}catch(Exception e){RelayState.busy=false;RelayState.message="无法打开浏览器，请安装浏览器后重试。";}});
    }catch(Exception e){RelayState.busy=false;RelayState.message=e.getMessage();}});}
    private void callback(Intent i){Uri u=i.getData();if(u==null)return;i.setData(null);
        if(!"relay-enterprise-android".equals(u.getScheme())||!"auth".equals(u.getHost())||!"/callback".equals(u.getPath())||u.getQueryParameters("ticket").size()!=1||u.getQueryParameters("transaction").size()!=1||transaction==null||!transaction.equals(u.getQueryParameter("transaction"))||verifier==null||loginUntil<System.currentTimeMillis()){RelayState.message="登录回调无效或已过期，请重新登录。";return;}
        String v=verifier,tx=transaction,ticket=u.getQueryParameter("ticket");verifier=null;transaction=null;work(()->{var r=RelayState.api.exchange(ticket,v,tx);RelayState.token=r.getString("token");RelayState.name=r.getString("name");RelayState.sessionExpires=Policy.date(r.getString("expiresAt"));RelayState.message="飞书登录成功，正在同步配置…";
            RelayState.policy=RelayState.api.policy(RelayState.token);RelayState.selectDefaults();RelayState.message="配置已同步，可以连接。";});}
    private void choose(String pool,String route){String oldPool=RelayState.pool,oldRoute=RelayState.route;work(()->{try{if(RelayState.connected&&RelayVpnService.active!=null)RelayVpnService.active.select(route);RelayState.pool=pool;RelayState.route=route;}catch(Exception e){RelayState.pool=oldPool;RelayState.route=oldRoute;throw e;}});}
    private void prepareVPN(){Intent p=VpnService.prepare(this);if(p!=null)startActivityForResult(p,2);else startVPN();}
    protected void onActivityResult(int r,int result,Intent data){super.onActivityResult(r,result,data);if(r==2){if(result==RESULT_OK)startVPN();else RelayState.message="未授予系统 VPN 权限，连接未启动。";}}
    private void startVPN(){startForegroundService(new Intent(this,RelayVpnService.class).setAction("connect"));}
    private void pickMode(){new AlertDialog.Builder(this).setTitle("应用代理范围").setSingleChoiceItems(new String[]{"全部应用","仅选定应用走代理","排除选定应用"},List.of("all","include","exclude").indexOf(RelayState.appMode),(d,i)->{RelayState.appMode=List.of("all","include","exclude").get(i);d.dismiss();if(i==0)saveApps();else pickApps();}).setNegativeButton("取消",null).show();}
    private void pickApps(){var launch=new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);var results=getPackageManager().queryIntentActivities(launch,0);var byPkg=new TreeMap<String,String>();for(var r:results)if(!r.activityInfo.packageName.equals(getPackageName()))byPkg.put(r.activityInfo.packageName,r.loadLabel(getPackageManager()).toString());var packages=new ArrayList<>(byPkg.keySet());packages.sort(Comparator.comparing(byPkg::get));String[] labels=packages.stream().map(byPkg::get).toArray(String[]::new);boolean[] checked=new boolean[labels.length];var selected=new HashSet<>(RelayState.apps);for(int j=0;j<checked.length;j++)checked[j]=selected.contains(packages.get(j));
        new AlertDialog.Builder(this).setTitle("选择已安装应用").setMultiChoiceItems(labels,checked,(d,i,c)->{if(c)selected.add(packages.get(i));else selected.remove(packages.get(i));}).setPositiveButton("保存",(d,w)->{RelayState.apps.clear();RelayState.apps.addAll(selected);saveApps();}).setNegativeButton("取消",null).show();}
    private void saveApps(){getPreferences(0).edit().putString("appMode",RelayState.appMode).putStringSet("apps",new HashSet<>(RelayState.apps)).apply();signature="";}
}

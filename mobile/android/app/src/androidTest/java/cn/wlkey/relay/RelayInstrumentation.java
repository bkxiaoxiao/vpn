package cn.wlkey.relay;
import android.app.Instrumentation;
import android.os.Bundle;
import org.json.*;
import io.nekohasekai.libbox.Libbox;
import java.time.Instant;

/** Runs on an Android runtime against the packaged Java/JNI core, without production credentials. */
public final class RelayInstrumentation extends Instrumentation {
    int checks;
    public void onCreate(Bundle b){super.onCreate(b);start();}
    void check(boolean value,String message){if(!value)throw new AssertionError(message);checks++;}
    interface Action{void run()throws Exception;}
    void rejects(Action action)throws Exception{boolean rejected=false;try{action.run();}catch(Exception e){rejected=true;}check(rejected,"untrusted input accepted");}
    JSONObject fixture()throws Exception{return new JSONObject().put("authentication","feishu").put("revision",1).put("expiresAt",Instant.now().plusSeconds(3600).toString()).put("resourcePools",new JSONArray().put(new JSONObject().put("id","p").put("name","测试资源池").put("routes",new JSONArray().put("fixture-node")))).put("config",new JSONObject().put("outbounds",new JSONArray().put(new JSONObject().put("type","shadowsocks").put("tag","fixture-node").put("server","127.0.0.1").put("server_port",8388).put("method","aes-128-gcm").put("password","synthetic-test-only"))));}
    public void onStart(){Bundle result=new Bundle();try{
        for(String url:new String[]{"http://example.com","https://user:pass@example.com","https://example.com/path","https://example.com?secret=x"})rejects(()->new EnterpriseAPI(url));
        EnterpriseAPI api=new EnterpriseAPI(EnterpriseAPI.DEFAULT_SERVER);check(api.base.startsWith("https://"),"HTTPS required");
        var j=fixture().put("authentication","local");rejects(()->new Policy(j));
        var expired=fixture().put("expiresAt","2000-01-01T00:00:00Z");rejects(()->new Policy(expired));
        var foreign=fixture();foreign.getJSONArray("resourcePools").getJSONObject(0).put("routes",new JSONArray().put("unauthorized"));rejects(()->new Policy(foreign));
        Policy p=new Policy(fixture());String config=p.coreConfig("fixture-node","test-selector","synthetic-control-secret",44989,"control.example.com");Libbox.checkConfig(config);checks++;
        rejects(()->p.coreConfig("unauthorized","test-selector","secret",44989,"control.example.com"));
        check(!new EnterpriseAPI.Failure("核心校验失败",0).endsSession(),"local failure must retain login");
        check(new EnterpriseAPI.Failure("设备停用",403).endsSession(),"revocation must end login");
        check(Libbox.version().equals("1.13.21"),"pinned core required");
        result.putString("stream","PASS "+checks+" native Android checks; real libbox "+Libbox.version()+"\n");finish(-1,result);
    }catch(Throwable e){result.putString("stream","FAIL: "+e+"\n"+android.util.Log.getStackTraceString(e));finish(0,result);}}
}

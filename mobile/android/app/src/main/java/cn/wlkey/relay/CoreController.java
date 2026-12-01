package cn.wlkey.relay;
import java.net.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

final class CoreController {
    final int port; final String secret,selector;
    CoreController(int port,String secret,String selector){this.port=port;this.secret=secret;this.selector=selector;}
    JSONObject request(String name,String tail,String method,JSONObject body)throws Exception{
        String path="/proxies/"+URLEncoder.encode(name,"UTF-8").replace("+","%20")+tail;
        HttpURLConnection c=(HttpURLConnection)new URL("http://127.0.0.1:"+port+path).openConnection(Proxy.NO_PROXY);
        c.setRequestMethod(method);c.setConnectTimeout(3000);c.setReadTimeout(8000);c.setRequestProperty("Authorization","Bearer "+secret);
        try{if(body!=null){c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json");try(var out=c.getOutputStream()){out.write(body.toString().getBytes(StandardCharsets.UTF_8));}}
            int s=c.getResponseCode();if(s<200||s>=300)throw new java.io.IOException("线路控制请求失败");String t=EnterpriseAPI.read(c.getInputStream());return t.isBlank()?new JSONObject():new JSONObject(t);
        }finally{c.disconnect();}
    }
    void select(String route)throws Exception{request(selector,"","PUT",new JSONObject().put("name",route));if(!request(selector,"","GET",null).getString("now").equals(route))throw new java.io.IOException("线路切换未确认");}
    String delay(String route){try{return request(route,"/delay?timeout=5000&url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204","GET",null).getInt("delay")+" ms";}catch(Exception e){return "不可达";}}
}

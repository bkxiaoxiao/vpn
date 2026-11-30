let current;
let localBusy = false;
const $ = id => document.getElementById(id);

async function request(type, data = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...data });
  if (!result?.ok) throw new Error(result?.error || "无法读取扩展状态，请重新打开扩展。");
  return result.state;
}
function options(select, items, chosen, empty) {
  const previous = select.value;
  select.replaceChildren();
  if (!items.length) { const option = document.createElement("option");option.textContent = empty;option.value = "";select.append(option); }
  for (const item of items) { const option = document.createElement("option"); option.value = item.id;option.textContent = item.label;select.append(option); }
  select.value = chosen || previous;
}
function render(state) {
  current = state;
  const busy = localBusy || state.busy;
  $("loginCard").hidden = state.authenticated;
  $("workspace").hidden = !state.authenticated;
  if (document.activeElement !== $("serverAddress")) $("serverAddress").value = state.serverAddress;
  $("serverAddress").disabled = busy || state.authenticated;
  $("headline").textContent = state.connected ? "连接已就绪" : state.authenticated ? "企业线路，随时连接" : "以企业身份连接";
  $("subtitle").textContent = state.connected ? "通过企业 HTTPS 网关安全访问所选线路。" : "使用飞书身份，获取管理员分配的企业线路。";
  $("status").textContent = state.connected ? "● 已连接" : state.authenticated ? "已认证" : "未登录";
  $("status").classList.toggle("connected", state.connected);
  $("employeeName").textContent = state.name;
  $("avatar").textContent = Array.from(state.name || "员")[0];
  $("revision").textContent = state.revision ? `配置 v${state.revision}` : "等待配置";
  options($("pool"), state.resourcePools.map(pool => ({ id: pool.id, label: `${pool.name} · ${pool.routes.length} 条` })), state.selectedPoolId, "尚无已授权资源池");
  const pool = state.resourcePools.find(pool => pool.id === state.selectedPoolId);
  const routes = state.routes.filter(route => pool?.routes.includes(route.id));
  options($("route"), routes.map(route => ({ id: route.id, label: route.name })), state.selectedRouteId, "尚无可用线路");
  $("pool").disabled = busy || !state.resourcePools.length;
  $("route").disabled = busy || !routes.length;
  const active = state.routes.find(route => route.id === state.activeRouteId);
  $("activeRoute").hidden = !state.connected;
  $("activeRoute").textContent = active ? "当前连接：" + active.name + (pool?.routes.includes(active.id) ? "" : "（其他资源池）") : "";
  const gateway = state.gateway;
  $("gatewayLabel").textContent = !gateway?.configured ? "管理员尚未配置浏览器网关" : gateway.ready ? "企业网关已就绪" : gateway.error || "等待网关上线";
  $("gatewayState").classList.toggle("ready", gateway?.ready === true);
  $("excluded").hidden = !state.excludedRoutes.length;
  $("excludedTitle").textContent = `${state.excludedRoutes.length} 条线路暂不可用`;
  $("excludedList").replaceChildren();
  for (const route of state.excludedRoutes) { const item = document.createElement("li");item.textContent = `${route.name}：${route.reason}`;$("excludedList").append(item); }
  $("login").disabled = busy;
  $("login").textContent = busy ? "正在等待飞书认证…" : "通过飞书登录";
  $("logout").disabled = localBusy;
  $("sync").disabled = busy;
  $("connect").hidden = state.connected;
  $("connect").disabled = busy || !routes.length || !gateway?.configured || !gateway.ready;
  $("disconnect").hidden = !state.connected;
  $("disconnect").disabled = busy;
  $("spinner").hidden = !busy;
  $("message").textContent = state.message;
}
async function act(type, data) {
  if (localBusy) return;
  localBusy = true;if (current) render(current);
  try { render(await request(type, data)); }
  catch (error) { if (current) current = { ...current, message: error.message };$("message").textContent = error.message; }
  finally { localBusy = false;if (current) render(current); }
}
$("login").addEventListener("click", () => act("login", { serverAddress: $("serverAddress").value }));
$("logout").addEventListener("click", () => act("logout"));
$("sync").addEventListener("click", () => act("sync"));
$("connect").addEventListener("click", () => act("connect"));
$("disconnect").addEventListener("click", () => act("disconnect"));
$("pool").addEventListener("change", () => act("pool", { poolId: $("pool").value }));
$("route").addEventListener("change", () => act("route", { routeId: $("route").value }));
request("state").then(render).catch(error => { $("message").textContent = error.message; });
const poll = setInterval(() => { if (!localBusy) request("state").then(render).catch(() => {}); }, 1200);
window.addEventListener("pagehide", () => clearInterval(poll));

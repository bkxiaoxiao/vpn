// Node-level pool membership and explicit, reviewable bulk employee grants.
let employeeDepartment = "", includeChildren = true;
const selectedEmployees = new Set();
const originalEmployees = employees;
const originalRender = render;
const originalResourcesTable = resourcesTable;

function filteredEmployees() {
  const ids = new Set(employeeDepartment ? [employeeDepartment] : []);
  if (employeeDepartment && includeChildren) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of state.feishu?.departments || [])
        if (ids.has(d.parentId) && !ids.has(d.id)) { ids.add(d.id); changed = true; }
    }
  }
  return state.employees.filter((e) => matches(e.name, e.dept, e.openId)
    && (!employeeDepartment || (employeeDepartment.startsWith("manual:")
      ? e.dept === employeeDepartment.slice(7)
      : (e.departmentIds || []).some((id) => ids.has(id)))));
}
function departmentFilter() {
  const departments = state.feishu?.departments || [];
  const manual = [...new Set(state.employees.filter((e) => !e.departmentIds?.length).map((e) => e.dept))];
  return `<select id="employee-department" aria-label="按部门筛选"><option value="">全部部门</option>${departments.map((d) =>
    `<option value="${esc(d.id)}" ${employeeDepartment === d.id ? "selected" : ""}>${esc(d.name)}</option>`).join("")}${manual.map((name) =>
    `<option value="manual:${esc(name)}" ${employeeDepartment === "manual:" + name ? "selected" : ""}>${esc(name)}（手动）</option>`).join("")}</select><label class="inline-check"><input type="checkbox" id="include-child-departments" ${includeChildren ? "checked" : ""}>包含下级部门</label>`;
}
employeeTable = function () {
  const rows = filteredEmployees();
  return table([`<input type="checkbox" id="select-employees" aria-label="全选当前筛选员工" ${rows.length && rows.every((e) => selectedEmployees.has(e.id)) ? "checked" : ""}>`, "员工 / 飞书身份", "部门", "资源池", "设备", "授权状态", ""], rows.map((e) => {
    return `<tr><td><input type="checkbox" data-select-employee="${esc(e.id)}" aria-label="选择 ${esc(e.name)}" ${selectedEmployees.has(e.id) ? "checked" : ""}></td><td><div class="employee"><span class="avatar">${esc(e.name.slice(0, 1))}</span><span><strong>${esc(e.name)}</strong><small>${esc(e.openId)}</small></span></div></td><td>${esc(e.dept)}</td><td>${e.poolIds.map((id) => esc(state.pools.find((p) => p.id === id)?.name || "已删除")).join("、") || "尚未分配"}</td><td>${e.devices.filter((d) => !d.revokedAt).length} 台</td><td>${badge(e.enabled ? "已授权" : e.directoryState === "active" ? "待授权" : "已停用")}</td><td><button class="text-link" data-employee="${e.id}">管理</button></td></tr>`;
  }));
};
employees = function () {
  return originalEmployees().replace(toolbar("搜索姓名、部门或飞书身份"),
    toolbar("搜索姓名、部门或飞书身份", departmentFilter()) + '<div class="bulk-bar"><span id="selection-count"></span><button class="btn primary" data-action="batch-employees">批量授权 / 分配资源</button><button class="text-link" data-action="clear-employees">清空选择</button></div>');
};
render = function () {
  if (state) for (const id of selectedEmployees)
    if (!state.employees.some((e) => e.id === id)) selectedEmployees.delete(id);
  originalRender();
  updateEmployeeSelection();
};
function updateEmployeeSelection() {
  if (page !== "employees" || !state) return;
  const rows = filteredEmployees(), counter = $("#selection-count"), all = $("#select-employees");
  if (counter) counter.textContent = `筛选结果 ${rows.length} 人 · 已选择 ${selectedEmployees.size} 人`;
  if (all) {
    const count = rows.filter((e) => selectedEmployees.has(e.id)).length;
    all.checked = rows.length > 0 && count === rows.length;
    all.indeterminate = count > 0 && count < rows.length;
  }
}
function batchEmployees() {
  const selected = state.employees.filter((e) => selectedEmployees.has(e.id));
  if (!selected.length) return notify("请勾选员工，或筛选部门后全选筛选结果");
  modal("批量授权与资源分配", `本次仅修改已勾选的 ${selected.length} 位员工，不自动授权部门未来新增成员。`,
    `<details class="batch-preview"><summary>查看本次 ${selected.length} 位员工（含跨筛选选择）</summary><ul>${selected.map((e) => `<li>${esc(e.name)} · ${esc(e.dept)} · ${e.enabled ? "已授权" : "未授权"}</li>`).join("")}</ul></details>
    ${select("访问授权", "access", [["keep", "保持当前授权状态"], ["enable", "授权使用 VPN"], ["disable", "停用并撤销会话与设备"]], "keep")}
    ${select("资源池分配方式", "poolMode", [["add", "追加（保留员工原有资源池）"], ["remove", "移除选中的资源池"], ["replace", "替换全部资源池（未选则清空）"]], "add")}
    ${checks("选择资源池", "poolIds", state.pools, [])}
    <p class="form-hint">分配资源池不会自动启用未授权员工。停用会撤销登录和设备；重新启用后需要重新登录。替换会覆盖原分配，请核对所选人员。</p>`,
    "应用到所选员工", async (d) => {
      const result = await api("/employees/batch", "POST", { employeeIds: selected.map((e) => e.id), access: d.get("access"), poolMode: d.get("poolMode"), poolIds: d.getAll("poolIds") });
      selectedEmployees.clear(); close(); await reload();
      notify(`已更新 ${result.updated} 位员工；节点变更请到配置发布中发布`);
    });
}
actions["batch-employees"] = batchEmployees;
actions["clear-employees"] = () => { selectedEmployees.clear(); render(); };

function nodeTable(nodes, resourceId) {
  return table(["节点名称", "协议", "服务器", "端口", "所属资源池", "操作"], nodes.map((n) => {
    const pools = state.pools.filter((p) => Array.isArray(p.nodeSelections)
      ? p.nodeSelections.some((s) => s.resourceId === resourceId && s.nodeIds.includes(n.id))
      : p.sourceIds.includes(resourceId));
    return `<tr><td><strong>${esc(n.name)}</strong>${n.jmsServiceId ? `<small>共享套餐 JMS-${esc(n.jmsServiceId)}</small>` : ''}${n.modified ? '<small>本地修改</small>' : ''}${n.compatibilityIssue ? `<br><small>${esc(n.compatibilityIssue)}</small>` : ''}</td><td>${esc(n.protocol)}${typeof n.chromeCompatible === "boolean" ? `<br><small title="${esc(n.chromeIssue || '协议可配置，连接质量需实际测试')}">${n.chromeCompatible ? 'Chrome 可直连' : 'Chrome 不支持'}</small>` : ''}</td><td>${esc(n.server)}</td><td>${esc(n.port)}</td><td>${pools.map((p) => esc(p.name)).join("、") || "尚未加入"}</td><td><div class="resource-row-actions"><button type="button" class="text-link" data-edit-node="${n.id}" data-source="${resourceId}">编辑</button><button type="button" class="text-link danger-text" data-delete-node="${n.id}" data-source="${resourceId}">删除</button>${n.modified ? `<button type="button" class="text-link" data-reset-node="${n.id}" data-source="${resourceId}">重置修改</button>` : ''}</div></td></tr>`;
  }));
}
resourcesTable = function (rows) {
  return resourceRows(rows) + rows.map((r) => `<details class="node-expander"><summary>${esc(r.name)} · 展开 ${r.nodeCount} 个节点${r.removedNodes?.length ? ` · 已删除 ${r.removedNodes.length} 个` : ''}</summary>${nodeTable(r.nodeDetails || [], r.id)}${removedNodeRows(r)}</details>`).join("");
};
function subscriptionHeaderSummary(r) {
  const s = r.subscriptionInfo;
  const error = r.refreshErrorAt || r.infoErrorAt;
  if (!s) return `<span class="muted">${r.sourceType === 'manual' ? '手动节点，无订阅统计' : error ? '检测失败，请重试' : '尚未检测，请刷新订阅'}</span>`;
  if (!s.available) return `<span class="muted">上游未提供流量及到期信息</span><small>检测于 ${fmtDate(s.checkedAt)}</small>${error ? '<small class="danger-text">本次检测失败，显示上次结果</small>' : ''}`;
  const traffic = s.unlimited ? '上游标记不限量' : s.remainingBytes !== null ? `剩余 ${bytes(s.remainingBytes)}` : '剩余流量：未提供';
  const usage = s.usedBytes !== null ? `已用 ${bytes(s.usedBytes)}${s.totalBytes > 0 ? ' / ' + bytes(s.totalBytes) : ''}` : s.totalBytes > 0 ? '总量 ' + bytes(s.totalBytes) : '';
  const expiry = s.expiresAt ? `${Date.parse(s.expiresAt) < Date.now() ? '已到期' : '到期'}：${fmtDate(s.expiresAt)}` : s.noExpiry ? '上游标记不过期' : '到期：未提供';
  return `<strong>${esc(traffic)}</strong>${usage ? `<small>${esc(usage)}</small>` : ''}<small>${esc(expiry)}</small>${error ? '<small class="danger-text">检测失败，当前为上次数据</small>' : ''}`;
}
function subscriptionSummary(r) {
  const services=r.jmsServices || [];
  if(!services.length)return subscriptionHeaderSummary(r);
  return `${r.subscriptionInfo?.available ? '<div class="jms-quota-source"><small>订阅响应头数据</small>'+subscriptionHeaderSummary(r)+'</div>' : ''}
    <small>JMS 套餐独立统计，不按节点重复累计</small>${services.map(s=>{
      const info=s.account?.info;
      return `<div class="jms-quota-source"><strong>JMS-${esc(s.serviceId)} · ${s.nodeCount} 个节点共享</strong>${info ? `<small>剩余 ${jmsBytes(info.remainingBytes)} · 已用 ${jmsBytes(info.usedBytes)} / 总量 ${jmsBytes(info.totalBytes)}</small><small>每月 ${info.resetDay} 日重置 · 到期：该接口未提供</small><small>检测于 ${fmtDate(info.checkedAt)}</small>${s.account.lastErrorAt ? '<small class="danger-text">本次查询失败，显示上次数据</small>' : ''}` : '<small class="muted">尚未关联此服务的流量查询链接</small>'}</div>`;
    }).join('')}`;
}
function jmsBytes(n) {
  if(n===0)return '0 B';const units=['B','KB','MB','GB','TB'];const i=Math.min(4,Math.floor(Math.log(n)/Math.log(1000)));
  return (n/1000**i).toFixed(i?2:0)+' '+units[i];
}
function resourceRows(rows) {
  return table(['资源名称 / 供应商', '格式 / 节点', '流量 / 到期 / 重置', '最近同步', '操作'], rows.map(r => `<tr>
    <td><div class="resource-title"><span class="resource-icon">${icon('globe')}</span><span><strong>${esc(r.name)}</strong><small>${esc(r.vendor)} · ${esc(r.sourceType === 'subscription' ? '订阅' : '手动节点')}</small></span></div></td>
    <td>${esc(r.format)} · ${r.nodeCount} 个<small>${badge(r.status)}</small></td>
    <td class="subscription-summary">${subscriptionSummary(r)}</td><td>${fmtDate(r.updatedAt)}${r.subscriptionInfo?.checkedAt ? `<small>信息检测 ${fmtDate(r.subscriptionInfo.checkedAt)}</small>` : ''}</td>
    <td><div class="resource-row-actions"><button class="text-link" data-resource="${r.id}">详情</button><button class="text-link" data-edit-resource="${r.id}">编辑</button>${r.sourceType === 'subscription' ? `<button class="text-link" data-refresh-resource="${r.id}">刷新</button>` : ''}<button class="text-link danger-text" data-delete-resource="${r.id}">删除</button></div></td></tr>`));
}
function removedNodeRows(r) {
  if (!r.removedNodes?.length) return '';
  return `<details class="node-expander"><summary>节点回收站 · ${r.removedNodes.length} 个</summary>${table(['节点名称', '删除时间', '操作'], r.removedNodes.map(n => `<tr><td>${esc(n.name)}</td><td>${fmtDate(n.removedAt)}</td><td><button type="button" class="text-link" data-restore-node="${n.id}" data-source="${r.id}">恢复节点</button></td></tr>`))}</details>`;
}
function resourceDetails(r) {
  modal('资源与节点明细', esc(r.name), `<div class="resource-info-card subscription-summary">${subscriptionSummary(r)}<small>供应商返回的账户总量，以供应商账单为准。</small></div>
    <p class="guide-text">上游地址和节点密钥不回显。编辑后按当前同步模式生效；删除会在后续配置下发时排除节点。节点删除与本地修改会在订阅刷新后保留。</p>
    ${r.sourceType === 'subscription' || r.jmsServices?.some(s=>s.account) ? `<button type="button" class="btn" data-inspect-resource="${r.id}">检测流量 / 到期信息</button><p class="form-hint">只更新供应商信息，不修改节点和配置发布。</p>` : ''}
    ${(r.jmsServices || []).map(s=>`<div class="jms-account-row"><span>JMS-${esc(s.serviceId)}</span><button type="button" class="text-link" data-configure-jms="${s.serviceId}" data-source="${r.id}">${s.account ? '更新查询链接 / 检测' : '关联流量查询链接'}</button></div>`).join('')}
    ${nodeTable(r.nodeDetails || [], r.id)}${removedNodeRows(r)}`, null);
  $('#overlay .modal').classList.add('wide-modal');
}
function configureJms(r,serviceId) {
  const configured=(r.jmsServices || []).find(s=>s.serviceId===serviceId)?.account;
  modal('关联 JMS 服务流量',`JMS-${esc(serviceId)} · 按 service ID 自动匹配所有订阅中的节点`,
    `${field('JMS 服务 ID','serviceId',serviceId).replace(' name=',' readonly name=')}
    <label class="field"><span>Bandwidth Counter API 链接</span><input name="url" type="password" autocomplete="new-password" ${configured ? '' : 'required'} placeholder="${configured ? '已加密保存；留空可直接检测' : '粘贴供应商提供的完整 HTTPS 查询链接'}"><small>链接含查询密钥，加密保存在服务端，不回显。仅支持 justmysocks.net / justmysocks6.net 的 getbwcounter.php。</small></label>
    <p class="form-hint">同一服务的多个节点共享一份套餐额度；不同 service 分开统计。重置日不是到期日。此操作不会改节点、资源池或配置发布。</p>`,
    configured ? '保存 / 检测' : '关联并检测', async d=>{
      const url=d.get('url').trim();
      if(url)await api('/jms/accounts','POST',{serviceId,url});
      else await api('/jms/accounts/'+serviceId+'/refresh','POST',{});
      close();await reload();resourceDetails(state.resources.find(x=>x.id===r.id));notify('JMS-'+serviceId+' 流量已更新，已按 service ID 自动关联');
    });
}
document.addEventListener('click',e=>{
  const el=e.target.closest('[data-configure-jms]');if(!el)return;e.stopImmediatePropagation();
  const r=state.resources.find(r=>r.id===el.dataset.source);if(r)configureJms(r,el.dataset.configureJms);
},true);
function resourceImpact(r, nodeId) {
  return state.pools.filter(p => Array.isArray(p.nodeSelections) ? p.nodeSelections.some(s => s.resourceId === r.id && (!nodeId || s.nodeIds.includes(nodeId))) : p.sourceIds.includes(r.id)).map(p => p.name);
}
function editResource(r) {
  modal('编辑订阅 / 节点资源', esc(r.name), `${field('资源名称','name',r.name)}${field('供应商','vendor',r.vendor)}${field('格式标签','format',r.format)}
    ${select('更新节点来源','sourceAction',[['keep','保留现有来源和节点'],['url','替换为新的 HTTPS 订阅'],['content','替换为手动节点 / 配置（停止订阅刷新）']],'keep')}
    <label class="field"><span>新的 HTTPS 订阅链接</span><input name="url" type="url" autocomplete="off" placeholder="仅替换时填写；现有地址不回显"></label>
    <label class="field"><span>新的节点链接 / Clash / sing-box 配置</span><textarea name="content" rows="5" autocomplete="off" placeholder="仅替换节点时填写；密钥不回显"></textarea></label>
    <p class="form-hint">保存名称等信息不会覆盖原订阅地址或密钥。替换来源会重新解析；资源池中的失效节点需重新选择，再按当前同步模式生效。</p>`, '保存修改', async d => {
      const body = { name:d.get('name'), vendor:d.get('vendor'), format:d.get('format'), version:r.version };
      const mode = d.get('sourceAction');
      if (mode !== 'keep') { const key = mode === 'url' ? 'url' : 'content'; body[key] = d.get(key).trim(); if (!body[key]) throw Error('请填写新的订阅链接或配置'); }
      const result = await api('/resources/'+r.id,'PUT',body); close(); await reload();
      notify("资源已保存；"+deliveryHint()+(result.warnings.length ? '；'+result.warnings.join('；') : ''));
    });
}
function editNode(r, n) {
  modal('编辑节点', `${esc(r.name)} · ${esc(n.protocol)}`, `${field('节点名称','name',n.name)}${field('服务器域名 / IP','server',n.server)}${field('端口','port',n.port,'number')}
    <label class="field"><span>替换节点连接配置（选填）</span><textarea name="content" rows="5" autocomplete="off" placeholder="一条节点 URI 或只含一条出站的 sing-box JSON"></textarea><small>留空保留原协议与密钥；修改密码或协议时粘贴完整新节点。</small></label>
    <p class="form-hint">修改保存在本地并优先于供应商刷新。节点 ID 与资源池选择保持；${esc(deliveryHint())}。“重置修改”可恢复上游节点。</p>`, '保存节点', d => {
      const body = { version:r.version };
      if (d.get('name') !== n.name) body.name = d.get('name');
      if (d.get('server') !== n.server) body.server = d.get('server');
      if (Number(d.get('port')) !== n.port) body.port = Number(d.get('port'));
      if (d.get('content').trim()) body.content = d.get('content').trim();
      return done(`/resources/${r.id}/nodes/${n.id}`,'PUT',body,deliveryHint());
    });
}
function confirmResourceAction(r, action, n) {
  const deleting = action === 'delete', restoring = action === 'restore';
  const target = n ? n.name : r.name, affected = resourceImpact(r,n?.id);
  const verb = deleting ? '删除' : restoring ? '恢复' : '重置修改';
  modal(`${verb}${n ? '节点' : '资源'}`, esc(target), `<p class="guide-text">${deleting ? '移入回收站，可恢复。后续下发配置会排除此资源/节点；已连接客户端在下次同步后停止使用相关线路。' : restoring ? '恢复后保留原资源池选择；历史已发布配置中的原线路可再次下发。' : '移除本地覆盖，恢复供应商原节点。'+esc(deliveryHint())+'。'}</p>
    <p class="guide-text">关联资源池：${esc(affected.join('、') || '无')}。资源池和员工账号不会被删除。</p>`, `确认${verb}`, () => {
      const path = `/resources/${r.id}${n ? '/nodes/'+n.id : ''}`;
      return done(path+(deleting ? '' : '/'+(restoring ? 'restore' : 'reset')),deleting ? 'DELETE' : 'POST',{version:r.version},`${verb}成功`);
    });
}
actions['resource-trash'] = () => {
  const rows = state.deletedResources || [];
  modal('资源回收站','恢复保留原资源池关系；不重新拉取上游，按当前同步模式生效。',table(['资源','供应商','删除时间','操作'],rows.map(r => `<tr><td>${esc(r.name)}</td><td>${esc(r.vendor)}</td><td>${fmtDate(r.deletedAt)}</td><td><button type="button" class="text-link" data-restore-resource="${r.id}">恢复</button></td></tr>`)) || '<p>回收站为空</p>',null);
  $('#overlay .modal').classList.add('wide-modal');
};
document.addEventListener('click', async e => {
  const el = e.target.closest('button'); if (!el) return;
  const action = ['editResource','deleteResource','restoreResource','refreshResource','inspectResource','editNode','deleteNode','restoreNode','resetNode'].find(k => el.dataset[k]);
  if (!action) return; e.stopImmediatePropagation();
  const nodeAction = action.endsWith('Node');
  const r = (action === 'restoreResource' ? state.deletedResources : state.resources).find(r => r.id === (nodeAction ? el.dataset.source : el.dataset[action]));
  if (!r) return;
  const n = nodeAction ? [...(r.nodeDetails || []),...(r.removedNodes || [])].find(n => n.id === el.dataset[action]) : null;
  try {
    if (action === 'editResource') editResource(r);
    else if (action === 'editNode') editNode(r,n);
    else if (action === 'refreshResource') { el.disabled=true; await api('/resources/'+r.id+'/refresh','POST',{}); await reload(); notify("订阅与流量信息已刷新；"+deliveryHint()); }
    else if (action === 'inspectResource') { el.disabled=true; const result=await api('/resources/'+r.id+'/info/refresh','POST',{}); await reload(); resourceDetails(state.resources.find(x=>x.id===r.id)); notify(result.updatedJms?.length ? `已更新 JMS 服务 ${result.updatedJms.join('、')}${result.failedJms?.length ? '；部分服务失败，保留上次数据' : ''}${result.headerError ? '；订阅头检测失败' : ''}；节点未修改` : result.subscriptionInfo?.available ? '已更新供应商流量与到期信息；节点未修改' : result.failedJms?.length ? 'JMS 查询失败，保留上次数据；订阅未提供流量信息' : '供应商本次未提供流量或到期信息；节点未修改'); }
    else confirmResourceAction(r,action.startsWith('delete') ? 'delete' : action.startsWith('restore') ? 'restore' : 'reset',n);
  } catch (error) { notify(error.message); } finally { el.disabled=false; }
},true);
editPool = function (p) {
  clearPoolDrag();
  const order = p?.resourceOrder || p?.nodeSelections?.map(s => s.resourceId) || p?.sourceIds || [];
  const rank = new Map(order.map((id,i) => [id,i]));
  const groups = [...state.resources].sort((a,b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  const selected = new Set();
  for (const r of state.resources) for (const n of r.nodeDetails || []) {
    const includes = Array.isArray(p?.nodeSelections)
      ? p.nodeSelections.some((s) => s.resourceId === r.id && s.nodeIds.includes(n.id))
      : p?.sourceIds.includes(r.id);
    if (includes) selected.add(r.id + ":" + n.id);
  }
  const stale = (p?.nodeSelections || []).reduce((count, s) => count + s.nodeIds.filter((id) =>
    !state.resources.find((r) => r.id === s.resourceId)?.nodeDetails?.some((n) => n.id === id)).length, 0);
  modal(p ? "管理资源池" : "创建资源池", "勾选要分配的节点，可跨订阅组合；未勾选的节点不会加入。",
    `${field("资源池名称", "name", p?.name)}${field("用途说明", "desc", p?.desc, "text", false)}
    ${select("适用客户端", "clientScope", [["all", "全部客户端"], ["desktop", "仅 macOS / Windows 客户端"], ["chrome", "仅 Chrome 扩展"]], p?.clientScope || "all")}
    <p class="form-hint">客户端范围与员工授权同时生效。自动同步启用后，资源池变更保存即生效。已选线路自动跟踪供应商地址和密钥轮换，订阅新增线路仍需另行勾选。</p>
    ${stale ? `<p class="form-hint">有 ${stale} 个已选节点被上游移除或更换；本次保存将移除失效选择。</p>` : ""}
    <label class="field"><span>搜索节点、服务器或订阅</span><input id="pool-node-search" type="search" placeholder="输入关键词筛选"></label>
    <div class="pool-order-toolbar"><span>拖动分组标题调整线路顺序，也可用 ↑ ↓ 按钮。</span><span><button type="button" class="text-link" data-pool-fold="collapse">全部折叠</button><button type="button" class="text-link" data-pool-fold="expand">全部展开</button></span></div>
    <div class="node-picker pool-sortable">${groups.map((r,i) => {
      const selectedOrder = p?.nodeSelections?.find(s => s.resourceId === r.id)?.nodeIds || [];
      const nodeRank = new Map(selectedOrder.map((id,i) => [id,i]));
      const nodes = [...(r.nodeDetails || [])].sort((a,b) => (nodeRank.get(a.id) ?? Infinity) - (nodeRank.get(b.id) ?? Infinity));
      return `<details class="node-source" data-pool-source="${r.id}"><summary class="node-source-title" draggable="true" data-pool-drag="${r.id}">
      <button type="button" class="pool-drag-handle" data-pool-handle="${r.id}" aria-label="拖动 ${esc(r.name)} 订阅分组" title="拖动排序">⠿</button><span class="pool-group-name"><b><span data-pool-position>${i+1}</span>. ${esc(r.name)} · ${esc(r.vendor)}</b><small data-pool-count></small></span>
      <span class="pool-group-actions"><button type="button" class="text-link" data-pool-move="up" data-pool-id="${r.id}" aria-label="上移 ${esc(r.name)} 分组">↑</button><button type="button" class="text-link" data-pool-move="down" data-pool-id="${r.id}" aria-label="下移 ${esc(r.name)} 分组">↓</button><button type="button" class="text-link" data-source-select="${r.id}">全选可见</button><button type="button" class="text-link" data-source-clear="${r.id}">清空可见</button></span></summary>
      ${nodes.map((n) => `<label class="node-choice" data-node-search="${esc([r.name, r.vendor, n.name, n.protocol, n.server, n.port].join(" ").toLowerCase())}"><input type="checkbox" name="nodeKeys" value="${r.id}:${n.id}" data-node-source="${r.id}" ${selected.has(r.id + ":" + n.id) ? "checked" : ""}><span><strong>${esc(n.name)}</strong><small>${esc(n.protocol)} · ${esc(n.server)}:${n.port}${n.compatibilityIssue ? ' · ' + esc(n.compatibilityIssue) : ''}</small></span></label>`).join("")}</details>`;
    }).join("") || '<p class="muted">请先导入订阅或节点。</p>'}</div><p class="form-hint" id="node-selection-count"></p><p class="form-hint" id="pool-order-status" role="status" aria-live="polite">当前顺序将在保存后按当前同步模式生效。</p>`,
    "保存资源池", (d) => {
      const resourceOrder = poolGroups().map(group => group.dataset.poolSource);
      const nodeSelections = resourceOrder.map(id => ({ resourceId:id, nodeIds:d.getAll("nodeKeys").filter(key => key.startsWith(id+":")).map(key => key.slice(id.length+1)) })).filter(s => s.nodeIds.length);
      return done("/pools" + (p ? "/" + p.id : ""), p ? "PUT" : "POST", { name: d.get("name"), desc: d.get("desc"), clientScope: d.get("clientScope"), nodeSelections, resourceOrder }, deliveryHint());
    });
  $("#overlay .modal").classList.add("wide-modal"); updateNodeCount();
};
function updateNodeCount() {
  const counter = $("#node-selection-count");
  if (counter) counter.textContent = "已选择 " + document.querySelectorAll('#modal-form [name="nodeKeys"]:checked').length + " 个节点";
  poolGroups().forEach((group,i) => {
    group.querySelector('[data-pool-position]').textContent=i+1;
    const inputs=[...group.querySelectorAll('[name="nodeKeys"]')];
    group.querySelector('[data-pool-count]').textContent=`已选 ${inputs.filter(input=>input.checked).length} / ${inputs.length} 条 · ${group.open ? '点击折叠' : '点击展开'}`;
    group.querySelector('[data-pool-move="up"]').disabled=i===0;
    group.querySelector('[data-pool-move="down"]').disabled=i===poolGroups().length-1;
  });
}
function poolGroups() { return [...document.querySelectorAll('#modal-form [data-pool-source]')]; }
let poolDrag = null;
function clearPoolDrag() {
  for (const group of poolGroups()) group.classList.remove('pool-dragging','pool-drop-before','pool-drop-after');
  poolDrag = null;
}
function movePoolGroup(source,target,after) {
  if (!source || !target || source===target || source.parentElement!==target.parentElement) return;
  target.parentElement.insertBefore(source,after ? target.nextElementSibling : target); updateNodeCount();
  const status=$('#pool-order-status'); if(status) status.textContent='分组顺序已调整；保存后客户端按此顺序显示。';
}
function poolDropTarget(x,y) { return document.elementFromPoint(x,y)?.closest('#modal-form [data-pool-source]'); }
function poolAutoScroll(y) {
  const picker=$('#modal-form .pool-sortable'); if(!picker) return;
  const rect=picker.getBoundingClientRect(); if(y<rect.top+35) picker.scrollTop-=14; else if(y>rect.bottom-35) picker.scrollTop+=14;
}
document.addEventListener('toggle',e=>{if(e.target.matches?.('[data-pool-source]'))updateNodeCount();},true);
// Pointer handle supports mouse and touch; the title also supports native HTML drag.
document.addEventListener('pointerdown',e=>{
  const handle=e.target.closest('[data-pool-handle]'); if(!handle || e.button!==0) return;
  e.preventDefault();clearPoolDrag();handle.focus();handle.setPointerCapture(e.pointerId);
  poolDrag={source:handle.closest('[data-pool-source]'),handle,pointer:e.pointerId,startY:e.clientY,moved:false};
});
document.addEventListener('pointermove',e=>{
  if(!poolDrag || poolDrag.pointer!==e.pointerId) return;
  if(!poolDrag.moved && Math.abs(e.clientY-poolDrag.startY)<5) return;
  poolDrag.moved=true;poolDrag.source.classList.add('pool-dragging');poolAutoScroll(e.clientY);
  const target=poolDropTarget(e.clientX,e.clientY);
  if(target && target!==poolDrag.source) {const rect=target.getBoundingClientRect();movePoolGroup(poolDrag.source,target,e.clientY>rect.top+rect.height/2);}
});
document.addEventListener('pointerup',e=>{if(poolDrag?.pointer===e.pointerId){if(poolDrag.handle.hasPointerCapture(e.pointerId))poolDrag.handle.releasePointerCapture(e.pointerId);clearPoolDrag();}});
document.addEventListener('pointercancel',()=>clearPoolDrag());
document.addEventListener('dragstart',e=>{
  const title=e.target.closest('[data-pool-drag]');if(!title)return;
  if(e.target.closest('button')){e.preventDefault();return;}
  clearPoolDrag();poolDrag={source:title.closest('[data-pool-source]')};poolDrag.source.classList.add('pool-dragging');
  e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',title.dataset.poolDrag);
});
document.addEventListener('dragover',e=>{
  if(!poolDrag || poolDrag.pointer!==undefined)return;
  const target=e.target.closest('[data-pool-source]');if(!target || !target.closest('.pool-sortable'))return;
  e.preventDefault();e.dataTransfer.dropEffect='move';poolAutoScroll(e.clientY);
  for(const group of poolGroups())group.classList.remove('pool-drop-before','pool-drop-after');
  if(target!==poolDrag.source){const rect=target.getBoundingClientRect();target.classList.add(e.clientY>rect.top+rect.height/2?'pool-drop-after':'pool-drop-before');}
});
document.addEventListener('drop',e=>{
  if(!poolDrag || poolDrag.pointer!==undefined)return;
  const target=e.target.closest('[data-pool-source]');if(target?.closest('.pool-sortable')){e.preventDefault();const rect=target.getBoundingClientRect();movePoolGroup(poolDrag.source,target,e.clientY>rect.top+rect.height/2);}clearPoolDrag();
});
document.addEventListener('dragend',()=>clearPoolDrag());
// Capture resource clicks before the original summary-only modal handler.
document.addEventListener("click", (e) => {
  const el = e.target.closest("button");
  if (!el) return;
  if (el.dataset.resource) {
    e.stopImmediatePropagation();
    const r = state.resources.find((r) => r.id === el.dataset.resource);
    resourceDetails(r);
  } else if (el.dataset.poolFold) {
    e.preventDefault();e.stopImmediatePropagation();
    for (const group of poolGroups()) group.open=el.dataset.poolFold==='expand';
    updateNodeCount();
  } else if (el.dataset.poolMove) {
    e.preventDefault();e.stopImmediatePropagation();
    const groups=poolGroups().filter(group=>!group.hidden),index=groups.findIndex(group=>group.dataset.poolSource===el.dataset.poolId);
    const target=groups[index+(el.dataset.poolMove==='up'?-1:1)];
    if(target)movePoolGroup(groups[index],target,el.dataset.poolMove==='down');
  } else if (el.dataset.poolHandle) {
    e.preventDefault();e.stopImmediatePropagation();
  } else if (el.dataset.sourceSelect || el.dataset.sourceClear) {
    e.preventDefault();e.stopImmediatePropagation();
    const id = el.dataset.sourceSelect || el.dataset.sourceClear;
    for (const input of document.querySelectorAll('[name="nodeKeys"]'))
      if (input.dataset.nodeSource === id && !input.closest(".node-choice").hidden) input.checked = !!el.dataset.sourceSelect;
    updateNodeCount();
  }
}, true);
document.addEventListener("change", (e) => {
  const target = e.target;
  if (target.dataset.selectEmployee) {
    if (target.checked) selectedEmployees.add(target.dataset.selectEmployee); else selectedEmployees.delete(target.dataset.selectEmployee);
    updateEmployeeSelection();
  } else if (target.id === "select-employees") {
    for (const employee of filteredEmployees()) {
      if (target.checked) selectedEmployees.add(employee.id); else selectedEmployees.delete(employee.id);
    }
    $("#results").innerHTML = employeeTable(); updateEmployeeSelection();
  } else if (target.id === "employee-department" || target.id === "include-child-departments") {
    employeeDepartment = $("#employee-department").value; includeChildren = $("#include-child-departments").checked;
    $("#results").innerHTML = employeeTable(); updateEmployeeSelection();
  } else if (target.name === "nodeKeys") updateNodeCount();
});
document.addEventListener("input", (e) => {
  if (e.target.id === "pool-node-search") {
    const term = e.target.value.trim().toLowerCase();
    for (const row of document.querySelectorAll(".node-choice")) row.hidden = !row.dataset.nodeSearch.includes(term);
    for (const group of poolGroups()) {
      if(term) {
        if(group.dataset.searchOpen===undefined)group.dataset.searchOpen=group.open?'yes':'no';
        group.hidden=![...group.querySelectorAll('.node-choice')].some(row=>!row.hidden);
        if(!group.hidden)group.open=true;
      } else {
        group.hidden=false;
        if(group.dataset.searchOpen!==undefined){group.open=group.dataset.searchOpen==='yes';delete group.dataset.searchOpen;}
      }
    }
    updateNodeCount();
  } else if (e.target.id === "search") updateEmployeeSelection();
});
const originalSettings = settings;
function systemAdministrators() {
  const admins = state.feishu?.administrators || [];
  return `<div class="system-admins"><div class="section-title"><h2>系统管理员</h2><button type="button" class="btn" data-action="add-system-admin">${icon("plus")}添加管理员</button></div>
    <p>选择可通过飞书登录本管理后台的账号，可管理资源、员工、配置与工作空间。此权限与员工 VPN 使用授权分别管理。</p>
    <div class="admin-list">${admins.map((a) => {
      const self = a.openId === me.feishuOpenId || (a.employeeId && a.employeeId === me.employeeId);
      return `<div class="admin-row"><span><strong>${esc(a.name)}</strong> ${self ? badge("当前账号", "neutral") : ""}<small>${esc(a.dept || "未同步部门")}</small><small>${esc(a.openId)}</small></span><button type="button" class="text-link" data-remove-admin="${esc(a.openId)}" ${self || admins.length <= 1 ? 'disabled title="需保留当前账号及至少一位管理员"' : ""}>移除</button></div>`;
    }).join("") || '<p class="muted">尚未设置飞书管理员。</p>'}</div>
    <p class="form-hint">添加后请使用对应飞书账号重新登录。移除后旧后台会话立即失效；当前账号不能移除自己，且至少保留一位管理员。账号还须在飞书应用可用范围内。</p></div>`;
}
settings = function () {
  const marker = "<p>同步不会自动授权新员工。明确离职、冻结或不再可见的已同步员工会被停用。</p>";
  return originalSettings().replace(marker, marker + systemAdministrators());
};
actions["add-system-admin"] = () => {
  if (!state.feishu?.configured) return notify("请先配置飞书应用并同步员工");
  const candidates = state.employees.filter((e) => !state.feishu.adminIds.includes(e.openId)
    && e.directoryState === "active");
  modal("添加系统管理员", "所选账号将有权登录并设置整个 VPN 管理后台。员工 VPN 授权保持原样。",
    `<label class="field"><span>搜索飞书账号</span><input type="search" id="admin-account-search" placeholder="搜索姓名、部门或飞书身份"></label>
    <div class="admin-candidates">${candidates.map((e) => `<label class="admin-choice" data-admin-search="${esc([e.name, e.dept, e.openId].join(" ").toLowerCase())}"><input type="radio" name="openId" required value="${esc(e.openId)}"><span><strong>${esc(e.name)}</strong><small>${esc(e.dept)}</small><small>${esc(e.openId)}</small></span></label>`).join("") || '<p class="muted">暂无可添加账号，请先同步飞书员工。</p>'}</div>`,
    candidates.length ? "添加为系统管理员" : null, (d) => done("/feishu/admins", "POST", { action: "add", openId: d.get("openId") }, "系统管理员已添加，请使用对应飞书账号重新登录"));
};
document.addEventListener("input", (e) => {
  if (e.target.id !== "admin-account-search") return;
  const term = e.target.value.trim().toLowerCase();
  for (const row of document.querySelectorAll(".admin-choice")) row.hidden = !row.dataset.adminSearch.includes(term);
});
document.addEventListener("click", (e) => {
  const el = e.target.closest("button[data-remove-admin]");
  if (!el || el.disabled) return;
  const a = state.feishu.administrators.find((a) => a.openId === el.dataset.removeAdmin);
  if (!a) return;
  modal("移除系统管理员", `${esc(a.name)} · ${esc(a.dept)}`,
    '<p class="guide-text">移除后该账号不能再管理后台，已有后台会话立即失效。员工 VPN 使用授权与资源池分配保持原样。</p>',
    "确认移除管理员", () => done("/feishu/admins", "POST", { action: "remove", openId: a.openId }, "系统管理员已移除"));
});
init();

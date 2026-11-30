# Relay 浏览器代理网关

此目录为保留的备选实现。当前用户已选择 `chrome-client/` 0.1.1 纯扩展直连，无需部署此组件、服务器或证书。

独立的浏览器流量转发组件，配合 `chrome-client/` 和现有企业控制服务。员工通过飞书登录后，仅获取当前浏览器会话的短期代理凭证及已授权线路名称；采购订阅和上游节点密钥只在控制服务与此网关之间传递。本组件没有流量字节采集、员工用量账本、gRPC/V2Ray 统计 API 或历史计量采集器依赖。

## 连接和选路

```text
Chrome 当前配置文件的 HTTPS 代理
  → TLS 前端：按浏览器租约验证专用 Basic 代理凭证
  → 对应节点的 127.0.0.1 HTTP 入口
  → sing-box 出站
  → 采购节点
```

一份 sing-box 配置为每个已发布节点创建独立的回环入口。员工切换节点只更新该员工租约对应的入口映射，并关闭该租约的旧连接；其他员工的连接保持运行。新增登录、注销和凭证续期不重启核心。

节点集合发生变化时，先校验并启动候选核心，再切换新连接入口。若完整配置校验失败，会逐节点检查并隔离不兼容节点；这些线路不确认就绪，其余有效线路继续运行。旧核心承接已有连接直至结束，最多排空 60 秒。管理员更新节点可能令超过此排空时间的长连接重新建立；普通员工选路不会触发全局核心重启。不支持的节点不能通过移除上游 TLS 使其“兼容”。

网关每 5 秒获取控制快照。快照有效期为 30 秒：暂时的控制请求失败可继续使用有效快照，快照过期后拒绝新请求并关闭已有连接。员工注销、设备撤销、账号停用、线路授权变更在下次成功同步时关闭对应租约的连接；租约自身到期也会关闭连接。控制服务不可达时的撤权上限由 30 秒快照有效期约束。

## 部署前提

- 独立 Linux VM/容器主机，能够访问采购节点；管理后台继续使用现有 Cloud Run。
- 代理域名及受 Chrome 信任且覆盖该域名的 TLS 证书。生产环境不使用自签名证书，不关闭 TLS 验证。
- 防火墙只需公开代理 TCP 443。内部核心入口和健康检查端口只监听回环，不公开管理端口。
- 控制服务已经登记浏览器网关域名和专用网关令牌，并允许 Chrome 扩展的固定身份登录。
- 使用非 root 容器用户时，证书文件需能被容器内 `node` 用户读取；私钥仅挂载只读，不放进镜像、Git 或聊天。

```sh
cd browser-gateway
cp .env.example .env
# 私下填入 CONTROL_URL、GATEWAY_TOKEN 和证书文件绝对路径。
docker compose up -d --build
docker compose ps
```

证书续期后重启本容器以重新载入文件。生产建议准备独立的备用网关并实测员工所在地的链路，单台实例仍是单点故障。此目录提供部署代码，不会自动创建云服务器、证书、DNS 或付费资源。

## 控制接口契约

所有请求使用 `Authorization: Bearer <GATEWAY_TOKEN>`，仅发送到配置的 HTTPS 控制源站，禁止重定向。令牌不转发到采购节点或浏览器。

`GET /api/browser-gateway/snapshot` 返回：

```json
{
  "version": 1,
  "issuedAt": "2026-11-30T00:00:00.000Z",
  "expiresAt": "2026-11-30T00:00:30.000Z",
  "digest": "opaque-configuration-digest",
  "nodes": [{"id": "node-id", "outbound": {"type": "http", "server": "edge.example.com", "server_port": 443, "tls": {"enabled": true}}}],
  "clients": [{"id": "lease-id", "username": "lease-user", "passwordHash": "64 lowercase hex SHA256 characters", "selectedNodeId": "node-id", "allowedNodeIds": ["node-id"], "expiresAt": "2026-11-30T08:00:00.000Z", "version": "lease-version-uuid"}]
}
```

`POST /api/browser-gateway/heartbeat` 发送 `{digest, ready, error?, appliedLeases:[{id,version}]}`。只有核心成功准备且快照已生效才报告 `ready:true`；控制服务据此确认员工选择的线路版本。错误消息固定，不含源站响应、节点密钥、代理密码或访问令牌。

## 安全边界

- 前端精确校验租约用户名及代理密码 SHA-256 哈希，拒绝未授权和过期租约。API 令牌不能充当代理密码。
- 在所有转发前移除 `Proxy-Authorization`、代理专用和 hop-by-hop 请求头。目标 HTTP 服务不会收到员工代理凭证。
- 拒绝回环、私网、链路本地、云元数据、保留地址和本地域名目标。DNS 查询包含私有结果时拒绝；将验证过的公网 IP 传给核心，避免另一次解析将目标换成私网。HTTPS 内的 SNI 和证书验证仍由浏览器完成。
- 采购节点本身的上游地址也须为公网端点，拨号固定为已验证的公网 IP，保留原 TLS SNI 与 WebSocket Host；每分钟刷新绑定，变化时使用候选核心切换。该保护没有生产环境关闭开关，回环测试仅通过依赖注入使用隔离节点。
- 上游节点仍可观察经其转发的目标地址；本服务不解密浏览器到 HTTPS 目标网站的 TLS 内容。
- 会话快照仅驻留内存。核心运行配置在 0700 临时目录的 0600 文件中，正常停止后删除；容器通过临时 tmpfs 保存配置，容器停止后不保留。裸机异常结束可能留下私有临时文件，应使用 systemd 的进程组退出保护和临时目录清理。机器管理员仍能访问运行进程与内存；这些文件权限不能对抗主机所有者。
- 每租约最多 256 个代理前端连接，总量最多 20000；正式容量需按并发和服务器资源压测。
- HTTPS CONNECT 和 HTTP 请求受支持；加密 WebSocket 通过 CONNECT 传输，明文 HTTP Upgrade 当前拒绝。

## 验证

需要 Node.js 24+；实际核心测试另需 sing-box 1.13.21 和 OpenSSL。

```sh
npm test
npm run check
# 可显式指定：SING_BOX_PATH=/path/to/sing-box npm test
```

测试使用隔离假账号、临时 TLS 证书和回环目标，生产代码的私网目标拒绝策略保持启用。代码测试/核心联通不等同于真实公网证书、员工网络、采购订阅和 Chrome 扩展完整验收。

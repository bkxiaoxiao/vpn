# Relay 企业 Chrome 扩展 · 纯扩展直连

0.1.1 复用现有企业服务的飞书登录与已授权资源池，直接连接采购订阅中 Chrome 原生支持的代理节点。无需远程网关或同时运行 macOS/Windows 客户端。扩展固定 ID `lkajbjlcaenibabpgelakmiobigccegk` 保持不变。

支持标准 HTTP/HTTPS 代理（可带用户名密码），以及不带认证、不带 TLS 的 SOCKS4/SOCKS5。Chrome 不支持 SOCKS 用户名密码认证；SS、VLESS、VMess、Trojan、TUIC 等协议不出现在可选列表。不兼容节点数量与原因可展开查看。自定义 SNI、跳过证书验证、Reality/uTLS、额外证书、传输层包装等 Chrome 不能直接配置的参数应由服务端排除，不能通过删除 TLS 参数降级兼容。HTTPS 代理的服务端证书由 Chrome 正常验证。

认证继续使用飞书、PKCE 和一次性票据。读取 `/api/browser/direct/policy` 仅取得兼容节点元数据；选择连接或切换后，`/api/browser/direct/connect`、`/select` 才返回该节点的地址及所需凭证。采购订阅地址、飞书 App Secret 和其他节点密码不返回扩展。凭证不经弹窗公共状态输出，也不写入 PAC。

企业访问令牌及当前节点的代理凭据仅放在可信扩展上下文可访问的 `storage.session`；非秘密服务地址与安装标识存于 `storage.local`。Worker 休眠可恢复会话，浏览器整体重启后需重新登录。关闭最后一个窗口不一定退出开启后台驻留的 Chrome 进程。

代理仅设置 `regular_only`，作用于当前 Chrome 配置文件的普通窗口/标签页，无痕禁用。控制服务与必要的飞书认证域名保持直连；其他普通 URL 使用已选节点，不添加代理故障时自动 DIRECT 回退。断开、注销和重启只清除本扩展的设置，不写回猜测的旧设置或覆盖其他扩展/企业策略；随后 Chrome 使用原有生效策略。

每 30 秒续期和同步。临时控制请求失败保留身份和有效期内的连接；配置过期时停止本扩展代理并允许重试。设备/账号撤权结束扩展会话；线路移除时停止代理并保留飞书身份。相同已授权节点的地址或凭证变更会自动应用最新参数。切换资源池只筛选列表，切换节点才修改代理；新请求使用新节点，已有连接可能在原节点完成。

纯直连需要将所选供应商节点凭证交给已授权浏览器。退出或管理员撤权会清除本扩展配置，但不能使采购共享账号在供应商侧失效，也不能承诺立即终止 Chrome 已缓存的全部连接。需要网络侧立即撤销时，须由供应商提供独立账号/撤销能力。

HTTP/HTTPS 代理认证仅响应 `isProxy` 且精确匹配当前节点主机和端口的挑战，并限制重试；匿名 SOCKS 不发送认证信息。HTTP 代理到节点这一段没有 TLS，HTTPS 代理有 TLS；访问 HTTPS 网站仍由浏览器验证目标站点证书。

```sh
cd chrome-client
npm test
npm run check
npm run package
```

产物位于 `dist/Relay-Enterprise-0.1.1-Chrome.zip`。解压后在 `chrome://extensions` 开发者模式中加载包含 `manifest.json` 的目录。0.1.0 升级后会清除旧网关代理，保留当前浏览器中仍有效的飞书会话，重新同步并选择直连节点即可。测试覆盖 Chrome/API 隔离响应；真实 Chrome 加载、飞书窗口及供应商出口还需实际安装验收。

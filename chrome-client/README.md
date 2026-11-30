# Relay 企业 Chrome 扩展

独立 Manifest V3 扩展，通过现有企业服务完成飞书认证、资源池同步及本人节点选择，通过远程 HTTPS 网关承载流量。固定 ID 为 `lkajbjlcaenibabpgelakmiobigccegk`，与早期 `extension/` 单用户版本分离。

需要配套浏览器 API 和已上线的可信 TLS 网关。扩展不包含供应商订阅地址或节点协议核心，不依赖 macOS/Windows 客户端，不更改系统代理。`regular_only` 仅覆盖当前 Chrome 配置文件的普通窗口；无痕明确禁用。

认证使用 `identity.launchWebAuthFlow`、PKCE 及短期单次票据，回调严格绑定固定扩展 ID、路径和当前事务。服务器必须仅允许这个扩展 Origin，不能开放任意 `chrome-extension://`。扩展不接收飞书 App Secret 或采购节点凭证。

访问令牌和网关凭据放在仅可信扩展上下文可访问的 `storage.session`；非秘密服务地址与安装标识存 `storage.local`。服务 Worker 休眠后可恢复会话，整个浏览器重启后需要重新登录。Chrome 运行后台应用时，关闭最后一个窗口不一定结束浏览器进程。

每 30 秒续期并读取授权策略。401/403 撤权会清除会话并停止浏览器代理；503/短暂网络故障保留身份和有效授权配置。配置有效期结束但控制服务仍不可达时停止流量并允许重试。池切换不更改实际连接；节点切换须等待网关确认本人线路后更新界面。

PAC 仅把控制服务和飞书认证固定域名设置为直连，其他普通浏览器 URL 走 HTTPS 网关且不配置 DIRECT 故障回退。网关出故障时请求失败，不会自动绕过代理直连。使用 Chrome 的 `clear({scope:'regular_only'})` 移除本扩展自己的设置，不将旧代理快照写回覆盖其他扩展或企业策略。

网关凭据仅响应 `details.isProxy`、精确匹配网关主机和端口的认证请求，并对同一 requestId 限制重试。公共弹窗状态不包含 Token、网关用户名或密码。扩展没有内容脚本。

```sh
cd chrome-client
npm test
npm run check
npm run package
```

ZIP 和可直接加载的目录在 `dist/`，包含 `安装与测试.txt`。先解压，在 `chrome://extensions` 开启开发者模式并加载包含 `manifest.json` 的文件夹；正式企业分发可使用 Chrome 管理策略或经过审核的 Chrome Web Store 包。

测试使用隔离的 Chrome API 与企业服务响应，验证登录绑定、等待网关 ACK、代理作用域、每人选路、凭证隔离、权限冲突、临时故障、撤权和浏览器重启。真实飞书窗口、Chrome 代理认证、网关证书、供应商出口以及多人并发需要部署后验收。

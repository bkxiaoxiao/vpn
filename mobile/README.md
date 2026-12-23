# Relay Android / iOS 企业客户端 0.1.1

原生 Android Java + VpnService、iOS SwiftUI + NEPacketTunnelProvider，使用固定的 sing-box/libbox 1.13.21。默认企业服务地址为 `https://vpn-243359801139.asia-east1.run.app`。

## 本版更新

国家旗帜与套餐流量状态合并显示：有剩余流量彩色，零流量、查询失败、未知或到期灰色；国家查不到显示地球。服务端启用资源池自动同步后，已选线路更新无需逐次发布；飞书认证与员工授权仍需满足。见 [配套说明](../docs/country-flags-live-delivery.md)。Android 测试签名与旧版可能不同，无法覆盖时需卸载旧测试版后重新登录。

## 已实现

- 必须通过真实飞书身份认证，使用 S256 PKCE、一次性票据、五分钟登录事务及独立平台回调。没有匿名连接、手动导入或本地模拟登录入口。
- 同步员工已授权、已发布的资源池和线路；连接期间可切换；首次连接后及每小时检测当前资源池延迟，也可手动测速。
- Android 前台 VPN 服务、iOS Network Extension 负责后台连接与会话维护：每 30 秒向服务端检查/续期，每 5 分钟刷新配置。网络异常保留登录，配置/会话租期到期停止 VPN；明确的身份拒绝、设备撤销及停用员工会停止连接。
- 登录令牌只存在应用进程或 VPN 扩展内存中，不写入偏好设置、VPN 配置、日志或安装包。切换应用/锁屏保持 VPN；退出账号、强制停止/系统终止后需要重新认证。iOS 主应用被系统清理而扩展仍运行时，可重新打开查看和控制现有连接；断开后需要重新登录。
- Android 支持从已安装且有启动入口的应用中选择“仅代理所选应用”“排除所选应用”。iOS 的任意应用枚举及按应用 VPN 需要企业 MDM 管理，本版为设备 VPN。
- 现有企业后台资源池的 `desktop` 范围用于原生客户端，包括 Windows、macOS、Android、iOS；Chrome 专属资源池不会发给原生客户端。

本版 VPN 断开后系统恢复正常直连，不实现“VPN 断开时阻断所有网络”的锁定模式。直连采购节点保留现有用量统计边界，不将供应商共享总流量冒充员工流量。

## 安装和签名

Android：支持 Android 8+ 的 arm64 真机，以及 x86_64 模拟器。`Relay-Android-0.1.1-test.apk` 是本地安装测试签名版本；正式企业分发应配置固定签名并保管密钥。不同签名之间无法覆盖升级。

iOS：最低 iOS 16，提供真机未签名 IPA 和 Xcode 工程。未签名 IPA **不能直接安装到 iPhone，也不是 TestFlight 包**。获得 Apple Developer 账号后，在 Xcode 将 `Relay`、`RelayTunnel` 两个 Target 都配置为同一开发者 Team，启用 Network Extensions → Packet Tunnel，按账号调整两个 Bundle ID，并同步修改 `Shared/MobileConfig.swift` 的 `bundle` 和 `tunnelBundle`。选择登记的真机运行或归档后通过 Ad Hoc/TestFlight 分发；不需要在聊天中提供证书私钥或账号密码。

## 可重复构建

工具：Go 1.25.14、JDK 17、Android SDK 35 / Build Tools 35.0.0 / NDK 28.0.13004108、Gradle 8.11.1；iOS 使用 macOS 和 Xcode（本次验证为 Xcode 26.6）。

```sh
bash mobile/scripts/build-core.sh android
bash mobile/scripts/build-android.sh
bash mobile/scripts/build-core.sh ios
bash mobile/scripts/build-ios.sh
```

需提前安装 Android SDK/NDK 并接受其官方许可，设置 `JAVA_HOME`、`ANDROID_HOME`；将 Gradle 8.11.1 加入 PATH，或设置 `RELAY_GRADLE`。`RELAY_SING_BOX_SOURCE` 可指定已下载的官方核心副本，脚本会校验精确 Git 修订。iOS 工程生成器仅用 Python 标准库。所有私钥、安装包、核心产物、缓存和本地 SDK 配置均被 Git 忽略。

## 验证

服务端：`cd enterprise-server && npm ci && npm test`。新增 Android/iOS 的真实认证协议测试采用独立内存数据库及合成飞书响应，不修改生产员工与授权。

Android：`gradle :app:lintDebug :app:assembleDebugAndroidTest`；模拟器安装 app 和 androidTest APK 后运行 `adb shell am instrument -w cn.wlkey.relay.test/cn.wlkey.relay.RelayInstrumentation`，覆盖 HTTPS 地址限制、拒绝伪造/过期/越权资源池、真实 JNI 核心配置校验、身份拒绝与普通错误区分。测试代码仅在独立 androidTest APK 中，正常安装包不包含测试认证入口。

iOS：`xcodebuild -project mobile/ios/Relay.xcodeproj -scheme Relay -destination 'platform=iOS Simulator,name=iPhone 17 Pro' CODE_SIGNING_ALLOWED=NO test`。覆盖授权策略边界和真实 libbox 配置校验。模拟器 UI 和编译通过不等于真机 VPN 通过；真实飞书身份与外购线路的完整联网测试仍需员工在设备上完成。iOS 真机 VPN 测试需开发者签名。

## 服务端配套

本次配套变更仅允许 `Android` / `iOS` 发起原有的 Feishu PKCE 登录，并按平台固定返回 `relay-enterprise-android://auth/callback`、`relay-enterprise-ios://auth/callback`。Windows/macOS/Chrome 的回调和授权检查保留。需将服务端更新到包含这项变更的版本后使用移动端登录。飞书开放平台仍使用原有服务端 HTTPS 回调，无需向手机下发 App Secret。

许可及完整核心来源见 `LICENSE`、`THIRD_PARTY_NOTICES.txt` 和构建脚本。

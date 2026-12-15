# macOS 透明代理扩展

这是可选的系统集成骨架。拿到 Apple Developer ID 之后才能签名、公证并让用户授权启用。SIP 保持开启。

它不修改 `/etc/hosts`，也不读取或改写 Stash、Clash 或其他代理客户端的配置。未列入策略的应用、浏览器、`rekordboxAgent` 和系统进程保持原来的网络路径。

## 启用前

1. 用 Developer ID 创建主应用和 Network Extension 目标，扩展点为 `com.apple.networkextension.app-proxy`。
2. 把 `Extension/Extension.entitlements` 配到扩展，并在开发者账号里打开 Network Extension 的 App Proxy 能力。
3. 用 Developer ID Application 证书签名主应用和扩展，再做公证。
4. 主应用通过 `Host/ExtensionManager.swift` 提交 `OSSystemExtensionRequest`。用户在系统设置里批准后，扩展才开始接收流量。
5. 缺少签名或用户拒绝时，向控制面板返回 `unsupported`，继续使用 VirtualDJ 原生插件模式。

## 转发边界

`Extension/TransparentProxyProvider.swift` 只在同时满足下面条件时，把 TCP 转到 `127.0.0.1:443`：

- `flow.metaData.sourceAppSigningIdentifier` 在 `allowedSigningIdentifiers` 里。
- `sourceAppAuditToken` 存在。
- 标识不在强制排除名单里。

其余 flow 返回 `false`，由系统按原路径处理。

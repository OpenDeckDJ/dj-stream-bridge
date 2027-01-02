# macOS 进程透明接管扩展（Network Extension）

基于 `NETransparentProxyProvider`（`com.apple.networkextension.app-proxy`）的按进程曲库流量透明接管实现，SIP 全程保持开启。

## 核心特性

- **零 `/etc/hosts` 修改、零 443 端口占用**：网关监听本机高端口（`127.0.0.1` 随机端口），不改写系统 `hosts`，退出或异常结束均不会污染全局域名解析。
- **与 Clash / Mihomo / Sing-box / Xray / Surge / Stash / VPN 零冲突共存**：
  - **直连 / VPN / TUN + Fake-IP 模式**：在内核 NECP socket flow 层按源进程 `audit_token`（`proc_pidpath` + `sourceAppSigningIdentifier`）匹配已绑定的 DJ 软件，再按 `remoteHostname` 或首包 TLS `ClientHello` SNI 精确分流；仅已绑定的曲库域名转入本机桥接入口，DJ 软件自身其他域名（账号授权、云同步、其他流媒体）与浏览器、`rekordboxAgent`、代理核心进程全部原路直通。
  - **系统 HTTP / SOCKS5 代理模式**：通过 `SCDynamicStore` 实时感知本机系统代理端口（如 `127.0.0.1:7890`），仅对已绑定 DJ 软件发往系统代理的 `CONNECT <目标域名>:443` 或 SOCKS5 `CONNECT` 按域名摘出曲库请求，其余请求原样交还代理软件处理。
- **异常自愈（Fail-Open）**：若主程序被强制结束导致本地入口未监听，扩展自动退回原目标直连并开启短时熔断，保证 DJ 软件不断网。

## 构建与签名

本机 Xcode 已登录 Apple Developer 账号时，直接运行：

```bash
node native/macos-netext/build.js --require-signed
npm run package:release
```

`package-release.js` 会自动内嵌已签名的 `com.opendeck.djmusicbridge.netext.systemextension` 与 `embedded.provisionprofile`，按从内到外顺序为内置 `node`（含 V8 JIT 权限）、`ffmpeg`、`routepeer` 及外层 `DJ Streaming Bridge.app` 完成签名校验。将生成的 `DJ Streaming Bridge.app` 放入 `/Applications` 后，在控制面板「设置与帮助 → 本机服务」即可一键开启「macOS 进程透明接管」。

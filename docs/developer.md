# 开发者文档

[返回主页 README](../README.md) · [English Developer Docs](developer.en.md) · [公开宿主规范](plugin-host.md)

---

## 1. 仓库分层与目录结构

<p align="center">
  <img src="assets/architecture.svg" alt="DJ Streaming Bridge 三层解耦架构图" width="100%" />
</p>

仓库按「**可独立公开的通用插件宿主**」与「**完整版桥接扩展**」清晰分层，目录边界即发布边界：

```text
dj-streaming-bridge/
├── cli.js                    # 唯一命令行入口（默认宿主 / panel / host / --restore / --uninstall / route）
├── src/
│   ├── host/                 # 公开版通用插件宿主（scripts/export-public.sh 整目录导出）
│   │   ├── index.js          # 17650 宿主启停、热重载与生命周期
│   │   ├── plugins.js        # 单文件插件发现、校验与注册
│   │   ├── transport.js      # 通用 HTTP 传输与跨平台状态目录
│   │   ├── bindings.js       # 软件与槽位绑定快照
│   │   ├── router.js         # 本机 TCP 进程路由（调用 routepeer）
│   │   ├── slots.js          # /v1/slots 槽位路由
│   │   ├── entries.js        # 声明式入口注册表、客户端已验证板块目录与按需网络计划
│   │   ├── section-routes.js # shared/section-routes.json 板块路由存储与热重载
│   │   ├── catalog/          # formats、serato-ids、feeds、feed-matcher、audio-file、read/write/cache、online-source、source-ids、playback、media、audio-settings
│   │   ├── accounts/         # login-flows、slot-accounts（B2B 多账号与 VIP 借权策略）
│   │   ├── panel/            # server.js、controller.js、public/{index.html,app.js,style.css}
│   │   └── system/           # integration、certificates（纯 Node CA）、recovery、installed-clients
│   └── bridge/               # 完整版桥接扩展（443 流媒体入口 + 共享账号库 + 系统 hosts）
│       ├── index.js          # 统一 17650 + 443 启动与 IPv6/进程绑定
│       ├── service.js        # 共享服务与 AsyncLocalStorage 账号/槽位上下文
│       ├── accounts/         # store（SQLite 锁多账号）、auth、connect（槽位登录代理）、verify
│       ├── gateways/         # server、adapters、controller、shared、tidal、soundcloud、kuvo、upstream
│       └── system/           # hosts.sh、rollback-hosts.js（运行时托管脚本）
├── native/
│   ├── routepeer/            # Go 本机 Socket 进程识别（含 build.js）
│   ├── virtualdj/            # C++ VirtualDJ OnlineSource 插件（含 build.js）
│   ├── macos-netext/         # 预留：macOS Network Extension 透明代理骨架
│   └── windows-network/      # 预留：Windows WFP 透明重定向头文件与边界说明
├── examples/                 # 官方示例插件：local-folder-plugin.js（本地目录）、custom-feed-plugin.js（纯元数据选单）
├── plugins/                  # Git 忽略：每个平台严格 1 个自包含单文件 *.js
├── scripts/                  # export-public.sh、package-release.js、validate-plugin.js
└── test/                     # test/host/（随公开导出运行）与 test/bridge/（完整网关/恢复/账号）
```

### 请求分流时序

```mermaid
sequenceDiagram
    autonumber
    participant DJ as DJ 软件 (djay / Serato / rekordbox / VDJ)
    participant Net as 本机回环 (443 HTTPS / 17650 HTTP)
    participant Peer as routepeer 进程识别 + Token/UA
    participant Bridge as 统一桥接宿主 (bindings + slot-accounts)
    participant Plugin as 单文件曲库插件 (plugins/*.js)

    DJ->>Net: 发起歌单 / 搜索 / 播放请求
    Net->>Peer: 识别来源 DJ 软件与槽位 (client, slot)
    Peer->>Bridge: 注入 AsyncLocalStorage 槽位上下文
    alt 未绑定该软件或槽位为 null
        Bridge-->>DJ: 透明透传至原始上游服务
    else 已绑定曲库插件
        Bridge->>Plugin: 读歌单 → 使用曲库账号（单号或 B2B 并发合并）
        Plugin-->>Bridge: 返回标准化曲目与封面（自动反代）
        DJ->>Bridge: 拖入卡座请求音频流（含 Range）
        Bridge->>Plugin: resolvePlayback → 使用指定 VIP 账号 + 全局音质档位
        Plugin-->>DJ: 输出适配容器的音频流（支持 206 跳转与磁盘缓存）
    end
```

---

## 2. 客户端适配与流量安全边界

1. **VirtualDJ Pro 原生插件（零系统侵入）**：`DJMusicBridge.bundle` / `DJMusicBridge.dll` 直连 `http://127.0.0.1:17650`，无需安装证书或修改 `hosts`。
2. **托管 443 通道（djay / Serato / rekordbox）**：
   - **按需零拦截**：`src/host/entries.js` 仅对当前已绑定的客户端与槽位签发对应域名的服务器证书 SAN 与受管 `hosts` 行；未绑定客户端或 `null` 槽位透明透传真实上游。
   - **纯 Node 证书与精确回滚**：`src/host/system/certificates.js` 无需外部 `openssl` CLI；`hosts` 行附带唯一 `session UUID`，退出控制面板或执行 `npm run restore` 自动精确还原，不碰既有代理软件配置。
3. **各客户端协议与音频格式要点**：
   - **djay Pro**：TIDAL 通道支持 MP3 直通与完整可定位 FLAC（必须带 `Content-Length` 与 `206 Range`）；SoundCloud 通道使用相对路径 ByteRange HLS。
   - **Serato DJ Pro**：TIDAL 通道按 FLAC / LC-AAC `.m4a` 交付；SoundCloud 通道输出 fMP4 HLS；`myserato` / `sera.to` 始终透明透传。
   - **rekordbox 7**：TIDAL 登录经由 `cloud.kuvo.com` 的 3 条 `ex_access_token/tidal*` 端点完成（JWT 必须含非空 `cuk` 字段），`src/bridge/gateways/kuvo.js` 仅本地应答这 3 条路径，其余全部 `cloud.kuvo.com` 请求（含 `rekordboxAgent`）透明反代真实上游；SoundCloud 通道走 Direct MP3。
4. **共享配置持久化**：
   - `shared/audio-settings.json`：全局音质（`lossless` / `exhigh` / `standard`）与是否无视客户端低档位降级，跨面板、`17650`、`443` 实时共享。
   - `shared/slot-accounts.json`：按 `<client>:<slot>` 保存 `{libraryProfileIds, playbackProfileId, mergeLabel}`，支持 B2B 多账号歌单合并（带 `[账号名]` 前缀、私有歌单按属主 Cookie 读取）与 VIP 播放借权（独立音频缓存桶）。
   - `shared/section-routes.json`：按 `<client>:<slot>:<section>`（支持 `*:<slot>:<section>` 全局默认）保存板块编排规则，包含 `mode`（`single` / `fallback` / `merge` / `subfolders`）、有序候选 `sources`、`dedupe`、`labelPrefix`、`limitPerSource`、`matchProvider`。
   - `shared/feed-matches.sqlite`：持久化元数据预匹配表（主键 `source_provider, source_raw_id, target_provider`），记录高精度锁定结果与置信度，二次加载零搜索。

---

## 3. 单文件明文插件契约

放入 `plugins/<name>.js` 即可自动发现（UTF-8 明文 CommonJS，≤ 512 KiB，无 NUL 字节，**零外部伴生文件**）：

```js
module.exports = {
  name: 'my-provider',          // 须与文件名一致（2–32 位小写字母/数字/短横线）
  displayName: '我的曲库插件',
  authKind: 'cookie',           // 'cookie' | 'session'
  chartPlaylistId: null,        // 可选：榜单歌单 ID
  localApi: false,              // 仅当依赖外部 3000 端口服务时设为 true

  // 可选：启动自检与面板一键刷新 Cookie 直接调用插件自身导出
  async verifyCookie(cookie) { return {ok: true, uid: '1', nick: 'DJ'}; },
  async refreshCookie(cookie) { return {ok: false, invalid: true, reason: '请重新登录'}; },

  // 可选：提供扫码/表单登录能力；通用工具由宿主通过 helpers.auth 注入
  createAuth({api, accounts, helpers}) { /* ... */ },

  createProvider(api, {cookieProvider} = {}) {
    return {
      searchTracks: async (query, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      getTrack: async (id) => ({provider: 'my-provider', id, title: '', artists: [], album: {}, durationMs: 0}),
      getUserPlaylists: async (uid, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      getPlaylistTracks: async (id, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      resolvePlayback: async (id, {authenticated, level, allowLow}) => ({url: '', format: 'flac', mimeType: 'audio/flac', bitrate: 999000}),
      // 也支持本地文件音源：return { localFile: '/abs/path/track.flac', format: 'flac', mimeType: 'audio/flac' }
      // 宿主校验与转封装均先 CoW 克隆到临时缓存，绝不移动或删除原始音频文件。

      // 可选（v1.2）：声明自定义板块数据源，支持纯选单插件（可省略 searchTracks 与 resolvePlayback）
      listFeeds: async () => ([
        {id: 'daily', title: '每日推荐', kind: 'tracks', group: '推荐', auth: 'none', metadataOnly: false},
        {id: 'sets', title: '自定义歌单', kind: 'collections', group: '歌单', auth: 'none'},
      ]),
      readFeed: async (feedId, {uid, limit, offset, cursor, childId, seedTrack, signal}) => ({
        items: [],
        total: 0,
        nextCursor: null,
      }),
      // 可选：searchPlaylists / getPlaylist / getLikedTracks / createPlaylist / updatePlaylist / deletePlaylist / addPlaylistTracks / removePlaylistTracks
    };
  },
};
```

> **v1.2 扩展机制说明**：
> 1. **内建自动 Feed**：无需修改现有曲库插件，宿主自动为已实现对应方法的插件合成 `builtin:liked`、`builtin:chart`、`builtin:playlists`、`builtin:curated`，可直接进入板块编排。
> 2. **跨插件 ID 隔离**：主曲库的数值 ID 与 Hot Cue 映射 100% 保持原样；从其他插件编排进来的曲目按来源插件独立分配 ID，并以来源插件自己的账号与独立缓存桶播放。
> 3. **虚拟只读歌单**：`subfolders` 模式及 `collections` Feed 返回的虚拟歌单全部附带只读保护，网关对误触发的增删改请求返回 `403 readonly_collection`，不会污染真实云端歌单。
> 4. **纯元数据预匹配**：声明 `metadataOnly: true` 的 Feed 若在板块路由中指定了 `matchProvider`，宿主会复用高精度匹配评分（阈值 `>= 0.95`）做有限并发预解析并写入 `shared/feed-matches.sqlite`。
> 5. **开箱模板**：详见 [examples/local-folder-plugin.js](../examples/local-folder-plugin.js) 与 [examples/custom-feed-plugin.js](../examples/custom-feed-plugin.js)。

```bash
npm run validate:plugin -- ./plugins/my-provider.js
npm run validate:plugin -- ./examples/local-folder-plugin.js
npm run validate:plugin -- ./examples/custom-feed-plugin.js
./scripts/export-public.sh /path/to/empty-dir --verify
```

### 音源检查与 SoundCloud HLS

每次装载重新取源。网关在授权范围内完整下载文件，检查音频帧、编码、采样率和有效码率，按源文件执行音质设置。试听、缺少授权或不完整的响应不会进入完整播放缓存。相同账号、音质策略、曲目和源文件内容可共用已有转换结果。同次装载的 `play`、`media`、清单和 Range 使用同一份文件。

djay 根据初始清单路径选解码器。MP3 使用 `djay.m3u8`，AAC 使用 `djay.aac.m3u8`。Serato 使用 `hls.m3u8`。兼容的 AAC-LC 直接重新封装。需要转换时，先用 FFmpeg 写入 M4A，再按编辑列表或 iTunSMPB 中的有效采样区间分段。macOS 用系统解码器处理 M4A 中的 HE-AAC，保留 SBR 的输出采样率。

当 FFmpeg 不可用时，若 `createProvider` 返回的对象声明了 `supportsAac: true`，宿主会给 `resolvePlayback` 传入 `preferAac: true`。插件应按所选档位请求原生 AAC，保留实际返回的格式、码率和试听信息。未声明的插件仍使用原有参数。如果已经返回 M4A，宿主同样会检查文件结构。预热和正式请求共用同一任务。

`src/bridge/gateways/aac-fmp4.js` 处理通过 HTTP(S) 完整取得的未加密单音轨文件，支持单个 `mdat`、32 位 `stco`、连续音频块、单声道或双声道 AAC-LC、每帧 1,024 个采样及可选的短尾帧。索引可在音频前后，最大 8 MiB。保留单条等速编辑和起始填充，按 [RFC 8216 §3.3](https://www.rfc-editor.org/rfc/rfc8216.html#section-3.3) 生成初始化段和可按字节读取的分段。换封装缓存用 `stream-aac.m4s`，转码缓存用 `stream.m4s`。试听、受保护或结构不支持的输入不会生成新的换封装缓存。诊断中的 `remux` 记录换封装结果。

若 AAC 格式不支持或码率过低，宿主会检查同一播放账号和音质下的 FFmpeg 缓存。只有清单和媒体文件完整，且按常规选源仍可取得满足码率要求的完整音源，且内容与缓存的原始输入一致，才会复用该缓存。

---

## 4. CLI、构建与自动化测试

```bash
# 运行与维护
node cli.js panel [--port 0] [--no-open]   # 启动可视化控制面板 + 17650 宿主
node cli.js                                # 仅按 bindings.json 启动 17650 曲库宿主
node cli.js host --cert PEM --key KEY      # 无头模式同时启动 17650 + 443 统一宿主
node cli.js --restore                      # 精确还原托管的 hosts 与会话状态
node cli.js --uninstall [--purge-data]     # 卸载托管证书与 VDJ 插件并恢复系统
node cli.js route --list-apps              # 列出本机检测到的 DJ 软件

# 原生编译、打包与回归
npm run build:router                       # 编译 Go 进程识别助手 routepeer
npm run build:virtualdj                    # 编译 C++ VirtualDJ 插件（.bundle / .dll）
npm run package:release                    # 生成当前平台开箱即用成品包（dist/）
npm test                                   # 运行全部 test/host + test/bridge（含 routepeer 与 VirtualDJ C++ D01–D13）
```

### 发布包与对应源码

公开宿主采用 [MPL-2.0](../LICENSE)，独立曲库插件另行分发。成品使用单独进程运行 FFmpeg 和 FFprobe。工具由 FFmpeg 8.1.4 和 LAME 3.100 构建，完整配置与许可见包内的 `THIRD-PARTY-NOTICES.txt` 和 `licenses/`。

1. 在已提交、干净的 Git 工作区打包。macOS 使用 Xcode 命令行工具。Windows x64 使用 MSYS2 UCRT64，按 [CI 工作流](../.github/workflows/catalog-router.yml) 安装 GCC 和构建工具，在 UCRT64 中先执行 `bash scripts/build-media.sh win32-x64`。两端还需 Node.js 22.13+、Go、CMake 和原生插件所需的 C++ 工具链。
2. 运行 `npm run package:release`。首次构建会下载并校验源码，打包时用内置 Node.js、FFmpeg 和 FFprobe 实测 MP3、FLAC、AAC 和 HLS。将 `dist/` 中的应用 ZIP（`DJ-Streaming-Bridge-v<版本>-<日期>-<系统>-<架构>.zip`）与同一提交的 `DJ-Streaming-Bridge-v<版本>-<日期>-<提交号>-sources.tar.gz` 一起提供下载。
3. 重建媒体工具时，解压源码包，在目录内运行 `bash scripts/build-media.sh`。原始归档位于 `.cache/media/sources/`。如需修改或重新链接，可在脚本解压后应用补丁，调整编译或链接参数再构建。用 `.cache/media/<平台>-<架构>/` 内的工具替换同目录下与 Node.js 并列的可执行文件。修改 macOS 应用后需重新签名。

---

## 5. 相关文档

- [公开宿主与 OnlineSource HTTP v1 规范](plugin-host.md)
- [VirtualDJ C++ 原生插件构建说明](../native/virtualdj/README.md)
- [macOS Network Extension 预留骨架说明](../native/macos-netext/README.md) · [Windows WFP 预留边界说明](../native/windows-network/README.md)

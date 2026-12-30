<div align="center">

<img src="docs/assets/hero-banner.svg" alt="DJ Streaming Bridge Banner" width="100%" />

# DJ 串流桥（DJ Streaming Bridge）

**在 djay Pro / Serato DJ Pro / rekordbox / Cross DJ / VirtualDJ 中，无缝接入可插拔的自有在线曲库**

[![语言: 简体中文](https://img.shields.io/badge/语言-简体中文-e2a34a?style=flat-square)](README.md)
[![Language: English](https://img.shields.io/badge/Language-English-31384a?style=flat-square)](README.en.md)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-8fbf8a?style=flat-square)](#快速上手)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.13-3c873a?style=flat-square)](#快速上手)

**简体中文** · [English](README.en.md) · [开发文档](docs/developer.md)

</div>

---

## 这是什么？

**DJ 串流桥（DJ Streaming Bridge）** 是一个本机运行的 DJ 曲库桥接工具与图形控制面板：

- **沿用你熟悉的 DJ 软件界面**：搜索、歌单、波形、Hot Cue、卡座播放全部留在原版软件中，无需改变打碟习惯。
- **插件化曲库与板块自由编排（v1.2）**：本仓库提供纯净通用桥接宿主，放入 `plugins/` 的任意单文件曲库、本地文件夹或自定义选单插件都可自由编排到 DJ 软件的各个侧边栏板块（如 Stream、Trending、精选、Rising Tracks、自定义歌单和 VirtualDJ 文件夹），支持多源合并、自动回退、子歌单和元数据跨平台自动配对。
- **小白友好、退出即还原**：内置图形控制面板、纯本机自签证书、**自动启动 443 替换网关**，退出应用时恢复系统 `hosts`。

| DJ 软件 | 接入方式 | 双槽独立绑定 | 音质与格式 | macOS | Windows |
| --- | --- | :---: | --- | :---: | :---: |
| **djay Pro** | 本机 443 通道 | ✅ | 无损 FLAC / 320k 直通 | ✅ | ✅ |
| **Serato DJ Pro** | 本机 443 通道 | ✅ | 自动适配 LC-AAC / HLS | ✅ | ✅ |
| **rekordbox 7** | 本机 443 通道 | ✅ | FLAC / MP3 直通 | ✅ | ✅ |
| **Cross DJ** | 本机 443 通道（SoundCloud 槽位） | 单槽 | 320k MP3 直通 | ✅ | — |
| **VirtualDJ Pro** | **原生 C++ 插件**（免证书、免改 `hosts`） | ✅ | 原生 Range 直拉 | ✅ | ✅ |

---

## 快速上手

> **成品包内置 Node.js、FFmpeg 和 FFprobe**（源码运行需 [Node.js 22+](https://nodejs.org/)，零 `npm install`）。

1. **下载并启动**：
   - **macOS**：解压 `DJ-Streaming-Bridge-v<版本>-<日期>-macOS-arm64.zip`，将 **`DJ Streaming Bridge.app`** 拖入「应用程序」并双击运行（首次若提示未验证开发者，右键 →「打开」）。
   - **Windows**：解压 `DJ-Streaming-Bridge-v<版本>-<日期>-Windows-x64.zip`，直接双击单文件 **`DJ Streaming Bridge.exe`** 运行（在右下角系统托盘驻留）。
2. **选软件、选曲库**。面板会列出本机的 DJ 软件。先选一款，再点常用的音乐平台。如果没有可选曲库，把可信的 `.js` 曲库插件拖进页面。
3. **点「保存并继续」**，按提示登录音乐平台。需要授权时，请先核对要修改的设置。到了「试播歌曲」这一步，就可以回到 DJ 软件里搜歌。可以关闭面板，记得让串流桥在后台运行。
4. **退出或排查问题**，右键点 macOS Dock 图标选「退出」，或右键点 Windows 托盘图标选「退出 DJ 串流桥」。遇到问题可先点面板右上角「导出日志到桌面」。

### 必须同时开代理怎么办？

建议先关代理，并**请务必先启动串流桥，再启动 DJ 软件**。必须同时开代理时，可照教程修改，或把**系统、代理软件名和本段说明**发给 AI，问它怎么改。请勿发送订阅链接、密钥或账号信息。

1. 在代理软件的「绕过代理 / 例外」里加入 `localhost`、`127.0.0.1`、`::1` 和下方用到的域名。只用 VirtualDJ 原生插件时，加前三项即可。
2. 开了 TUN 或增强模式，优先把 DJ 软件和 DJ Streaming Bridge 加入「绕过应用」。如果代理接管 DNS，开启「读取系统 hosts」，让下方域名跳过 Fake IP 和远程解析。单设 `DIRECT` 仍可能拿到虚拟地址。
3. 保存并重载代理配置，重启串流桥。等首页显示「生效中」后，打开 DJ 软件试播。仍有问题时，先关掉 TUN 再试。

<details>
<summary>展开查看域名，按已绑定的槽位添加</summary>

- TIDAL 槽位用 `api.tidal.com`、`auth.tidal.com`、`login.tidal.com`、`resources.tidal.com`、`listen.tidal.com`、`offer.tidal.com`。rekordbox 另加 `cloud.kuvo.com`。
- SoundCloud 槽位用 `api.soundcloud.com`、`api-partners.soundcloud.com`、`secure.soundcloud.com`。

可查阅 [macOS 代理例外](https://support.apple.com/zh-cn/guide/mac-help/mchlp2591/mac)、[Windows 代理例外](https://support.microsoft.com/en-us/windows/use-a-proxy-server-in-windows-03096c53-0554-4ffe-b6ab-8b1deee8dae1) 和 [Mihomo DNS 设置](https://wiki.metacubex.one/config/dns/)。

</details>

---

## 控制面板一览

### 1. 第一次连接

设置向导分为四步，依次是「选择软件」「选择曲库」「完成连接」和「试播歌曲」。需要两个曲库或想为某款软件指定账号时，在第二步点「连接两个曲库或指定账号」。下图使用演示数据。

<p align="center">
  <img src="docs/assets/panel-wizard.png" alt="从扫描结果中选择一款 DJ 软件" width="94%" />
</p>

### 2. 在 DJ 软件里搜歌

- **VirtualDJ** 使用原生插件，跳过证书和网关设置。刚装完插件时重启一次 VirtualDJ。在左侧打开「网络曲库 → DJMusicBridge」。即使列表显示 `0 Songs`，也可以在右上角输入歌名或歌手。把搜索结果拖到卡座，按播放键试听。
- **djay、Serato、rekordbox 和 Cross DJ（仅 macOS）** 首次还要在 DJ 软件里找到所选的 TIDAL 或 SoundCloud 入口，点「登录」。Cross DJ 使用 SoundCloud 入口；其余三款的两个入口可以各用一个曲库。首页会显示对应关系。

已有配置时，面板直接打开首页。选中一款软件就能看到曲库、使用的账号和下一步操作。想换平台时点「更改曲库」。缺少插件时按提示补回，点「重新加载曲库」即可沿用原配置。

<p align="center">
  <img src="docs/assets/panel-slots-b2b.png" alt="首页展示 VirtualDJ 的两个曲库、指定账号和搜歌位置" width="94%" />
</p>

### 3. 切换账号和调整音质

「音乐账号」列出各平台的当前账号和使用它的软件。点「管理已保存的账号」即可切换。想和朋友一起演出时，打开「首页 → 更改曲库 → 指定账号与合并歌单」，可以为每个入口分别选择歌单来源和播放账号。

<p align="center">
  <img src="docs/assets/panel-accounts.png" alt="查看音乐账号和关联的 DJ 软件" width="94%" />
</p>

<details>
<summary>查看 B2B 合并歌单示意图</summary>

<img src="docs/assets/b2b-routing.svg" alt="两个账号的歌单和播放设置" width="94%" />
</details>

「设置与帮助 → 播放音质」可选无损优先、极高或标准，保存后从下一首歌生效。管理插件、检查本机连接、清理缓存和还原系统设置也在「设置与帮助」里。

### 4. 自由编排侧边栏板块与自写扩展插件（v1.2 新增）

顶部导航栏的 **「板块编排」** 支持按 DJ 软件和入口（全局默认或指定软件）自由定制每个侧边栏板块的来源：

- **四种编排模式**：单源直连、失败顺延回退（Fallback）、多源去重合并（Merge）、折叠为多个只读子歌单（Subfolders）。
- **跨插件直接播放与本地音频**：任意板块里混入其他已装插件或本地文件夹插件的曲目，都能按来源插件的账号、音质与缓存独立播放，原有主曲库的 Hot Cue 与曲目 ID 保持不变。
- **纯元数据自动配对**：对于只提供歌单/榜单/电台元数据而不自带音源的自定义插件，指定一个可播放曲库作为「匹配目标」，宿主机通过持久化 SQLite 缓存完成一次精确匹配后，下次打开直接复用，支持在面板中实时试读前 5 首和一键重新匹配。
- **开箱示例插件**：仓库内置 [本地文件夹曲库插件](examples/local-folder-plugin.js) 与 [纯元数据自定义选单插件](examples/custom-feed-plugin.js)，复制到 `plugins/` 即可立即体验或二次开发。

每次装歌时，串流桥会检查实际返回的格式、码率和采样率。比如点了 320 kbps，曲库实际给了 128 kbps，默认会按 128 kbps 处理。要播放低于 320 kbps 的有损音源，请选择「标准」或勾选允许低码率。设置对所有曲库生效。

djay 的 SoundCloud 入口可以直接播放 44.1 kHz MP3。遇到兼容的 AAC-LC M4A，djay 和 Serato 的 SoundCloud 入口会保留音频帧，重新封装成 HLS。HE-AAC 转 AAC-LC、MP3 重采样和 FLAC 转 AAC 使用包内的媒体工具。

---

## 常见问题与安全退出

- **如何恢复系统设置？** 打开「设置与帮助 → 本机连接」，点「停止网关并还原 hosts」或退出应用（菜单栏/托盘「退出 DJ 串流桥」）即可自动还原；即使应用异常崩溃，也可双击同目录的独立紧急脚本 `紧急还原系统网络.command`（macOS）/ `紧急还原系统网络.bat`（Windows）一键恢复系统网络。
- **串流桥会修改系统代理吗？** 串流桥保留原有代理设置。同时运行时，请按上面的代理教程设置例外。
- **为什么没有自带任何音乐平台插件？** 本仓库只维护纯净通用的桥接核心与控制面板，插件需由用户自行放入 `plugins/` 目录加载。

---

## 开发者文档

想了解三层系统架构、编写自己的曲库插件、对接本机 HTTP 接口、编译原生组件或运行自动化测试？

👉 **[进入完整开发文档（中文）](docs/developer.md)** · **[Developer Documentation (English)](docs/developer.en.md)** · **[公开宿主协议规范](docs/plugin-host.md)**

---

## 许可证

DJ Streaming Bridge 公开宿主的自有源码采用 [MPL-2.0](LICENSE)。以下声明适用于这些源文件（Exhibit A）。

> This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

曲库插件如由开发者独立编写、以单独文件提供，且未包含受 MPL 保护的宿主代码，可另行授权。公开仓库和官方核心包均不包含私有插件。

第三方组件保留各自的许可条款。官方核心包中的 `ffmpeg` 和 `ffprobe` 是独立运行的 [FFmpeg](https://ffmpeg.org/legal.html) 工具（LGPL 2.1+），MP3 编码使用 [LAME](https://lame.sourceforge.io/)（LGPL）。许可声明和全文见包内的 `THIRD-PARTY-NOTICES.txt` 和 `licenses/`。请将同版的 `DJ-Streaming-Bridge-v<版本>-<日期>-<提交号>-sources.tar.gz` 与成品 ZIP 一起下载，其中包含宿主、媒体组件源码和构建脚本。

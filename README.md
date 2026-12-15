<div align="center">

<img src="docs/assets/hero-banner.svg" alt="DJ Music Bridge Banner" width="100%" />

# DJ Music Bridge

**在 djay Pro / Serato DJ Pro / rekordbox / VirtualDJ 中，无缝接入可插拔的自有在线曲库**

[![语言: 简体中文](https://img.shields.io/badge/语言-简体中文-e2a34a?style=flat-square)](README.md)
[![Language: English](https://img.shields.io/badge/Language-English-31384a?style=flat-square)](README.en.md)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-8fbf8a?style=flat-square)](#快速上手)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.13-3c873a?style=flat-square)](#快速上手)

**简体中文** · [English](README.en.md) · [开发文档](docs/developer.md)

</div>

---

## 这是什么？

**DJ Music Bridge** 是一个本机运行的 DJ 曲库桥接工具与图形控制面板：

- **沿用你熟悉的 DJ 软件界面**：搜索、歌单、波形、Hot Cue、卡座播放全部留在原版软件中，无需改变打碟习惯。
- **插件化曲库**：本仓库只提供纯净通用桥接宿主，拿到任意单文件曲库插件放入 `plugins/` 文件夹即可自动识别使用。
- **小白友好 · 退出即还原**：内置图形控制面板、纯本机自签证书、**一键启停 443 替换网关**，不修改你现有的代理软件，关闭即自动恢复系统 `hosts`。

| DJ 软件 | 接入方式 | 双槽独立绑定 | 音质与格式 | macOS | Windows |
| --- | --- | :---: | --- | :---: | :---: |
| **djay Pro** | 本机 443 通道 | ✅ | 无损 FLAC / 320k 直通 | ✅ | ✅ |
| **Serato DJ Pro** | 本机 443 通道 | ✅ | 自动适配 LC-AAC / HLS | ✅ | ✅ |
| **rekordbox 7** | 本机 443 通道 | ✅ | FLAC / MP3 直通 | ✅ | ✅ |
| **VirtualDJ Pro** | **原生 C++ 插件**（免证书、免改 `hosts`） | ✅ | 原生 Range 直拉 | ✅ | ✅ |

---

## 快速上手

> **成品包开箱即用，无需安装 Node.js**（源码运行需 [Node.js 22+](https://nodejs.org/)，零 `npm install`）。

1. **下载并启动**：
   - **macOS**：解压 `DJ-Music-Bridge-macOS-arm64.zip`，将 **`DJ Music Bridge.app`** 拖入「应用程序」并双击运行（首次若提示未验证开发者，右键 →「打开」）。
   - **Windows**：解压 `DJ-Music-Bridge-Windows-x64.zip`，直接双击单文件 **`DJ Music Bridge.exe`** 运行（在右下角系统托盘驻留）。
2. **放入曲库插件**：在控制面板或顶部菜单栏/右下角托盘点击**「打开插件目录」**，把你的单文件曲库插件（`*.js`）放进去后点刷新即可自动识别。
3. **跟着向导点几下**：按 4 步向导完成软件扫描与本机证书信任后，点击**「一键启动 443 替换网关」**即可打开 DJ 软件直接打碟。

---

## 控制面板一览

### 1. 四步初始化向导（自动识别本机 DJ 软件）

自动扫描已安装的 DJ 软件并显示版本与运行状态；仅用 **VirtualDJ Pro 原生插件**时自动跳过根证书步骤。

<p align="center">
  <img src="docs/assets/panel-wizard.png" alt="四步初始化向导" width="94%" />
</p>

### 2. 一键 443 网关 · 全局音质 · B2B 多账号与 VIP 借权

- **一键启停 443 替换网关**：按需签发本机证书与托管 `hosts`，停止或退出自动还原。
- **全局音质控制**：统一设置无损优先（FLAC）/ 极高（320k）/ 标准，默认无视 DJ 软件自带音质开关，下一首歌生效。
- **B2B 多账号自由组合**：
  - **VIP 借权**：歌单选朋友的账号，播放时借用你的 VIP 账号拿完整无损音源。
  - **歌单合并**：同一槽位勾选多个账号自动合并歌单并标注 `[账号名]` 前缀。
  - **双槽独立**：两槽可绑同一平台的不同账号，或跨平台任意组合，实时热切换。

<p align="center">
  <img src="docs/assets/panel-slots-b2b.png" alt="443 网关、全局音质与 B2B 槽位" width="94%" />
</p>

<p align="center">
  <img src="docs/assets/b2b-routing.svg" alt="B2B 多账号与 VIP 借权示意图" width="94%" />
</p>

### 3. 跨软件共享多账号与 Cookie 自动校验

同一曲库平台支持保存多个账号（主号、小号、B2B 朋友号），在所有 DJ 软件间共享；启动自动校验 Cookie 有效性并尝试刷新。

<p align="center">
  <img src="docs/assets/panel-accounts.png" alt="共享多账号与 Cookie 校验" width="94%" />
</p>

---

## 常见问题与安全退出

- **如何恢复系统设置？** 点击面板的「停止网关并还原 hosts」或退出应用（菜单栏/托盘「退出 DJ Music Bridge」）即可自动还原；即使应用异常崩溃，也可双击同目录的独立紧急脚本 `紧急还原系统网络.command`（macOS）/ `紧急还原系统网络.bat`（Windows）一键恢复系统网络。
- **会影响 Clash / Stash / 系统代理吗？** 不会，本桥完全不修改系统代理设置。
- **为什么没有自带任何音乐平台插件？** 本仓库只维护纯净通用的桥接核心与控制面板，插件需由用户自行放入 `plugins/` 目录加载。

---

## 开发者文档

想了解三层系统架构、编写自己的曲库插件、对接本机 HTTP 接口、编译原生组件或运行自动化测试？

👉 **[进入完整开发文档（中文）](docs/developer.md)** · **[Developer Documentation (English)](docs/developer.en.md)** · **[公开宿主协议规范](docs/plugin-host.md)**

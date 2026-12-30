<div align="center">

<img src="docs/assets/hero-banner.svg" alt="DJ Streaming Bridge Banner" width="100%" />

# DJ Streaming Bridge

**Connect djay Pro, Serato DJ Pro, rekordbox, Cross DJ, and VirtualDJ to pluggable online music libraries — cleanly and natively.**

[![语言: 简体中文](https://img.shields.io/badge/语言-简体中文-31384a?style=flat-square)](README.md)
[![Language: English](https://img.shields.io/badge/Language-English-e2a34a?style=flat-square)](README.en.md)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-8fbf8a?style=flat-square)](#quick-start)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.13-3c873a?style=flat-square)](#quick-start)

[简体中文](README.md) · **English** · [Developer Docs](docs/developer.en.md)

</div>

---

## What Is DJ Streaming Bridge?

**DJ Streaming Bridge** is a local bridge and visual control panel that lets your favorite DJ software browse and play pluggable music libraries inside its native interface:

- **Native DJ Workflow**: Keep your familiar search bar, playlists, waveforms, Hot Cues, and deck controls.
- **Pluggable Libraries & Section Routing (v1.2)**: This repository ships the neutral open-core host. Drop any single-file catalog, local-folder, or custom feed plugin into `plugins/` and map sidebar sections (Stream, Trending, Featured, Rising Tracks, extra playlists, and VirtualDJ folders) across multiple plugins with merge, fallback, virtual subfolders, and persistent metadata matching.
- **Beginner-Friendly & Reversible**: Built-in visual Control Panel, pure-Node local CA, **automatic gateway startup** and automatic `hosts` rollback on exit.

| DJ Software | Integration | Independent Dual Slots | Audio Delivery | macOS | Windows |
| --- | --- | :---: | --- | :---: | :---: |
| **djay Pro** | Local `:443` Gateway | ✅ | Lossless FLAC / 320k passthrough | ✅ | ✅ |
| **Serato DJ Pro** | Local `:443` Gateway | ✅ | Auto LC-AAC / HLS adaptation | ✅ | ✅ |
| **rekordbox 7** | Local `:443` Gateway | ✅ | FLAC / MP3 passthrough | ✅ | ✅ |
| **Cross DJ** | Local `:443` Gateway (SoundCloud slot) | Single slot | 320k MP3 progressive | ✅ | — |
| **VirtualDJ Pro** | **Native C++ Plugin** (no CA cert, no `hosts` edit) | ✅ | Native Range streaming | ✅ | ✅ |

---

## Quick Start

> **Release bundles include Node.js, FFmpeg and FFprobe** — running directly from source requires [Node.js 22+](https://nodejs.org/) with zero `npm install`.

1. **Download & Launch**:
   - **macOS**: Extract `DJ-Streaming-Bridge-v<version>-<date>-macOS-arm64.zip`, drag **`DJ Streaming Bridge.app`** to Applications, and double-click to launch (first run on unsigned build: right-click → **Open**).
   - **Windows**: Extract `DJ-Streaming-Bridge-v<version>-<date>-Windows-x64.zip` and double-click the single-file **`DJ Streaming Bridge.exe`** (lives cleanly in the system tray).
2. **Pick a DJ app and a library.** Choose one of the detected apps, then choose your music platform. If the list is empty, drag a trusted `.js` library plugin into the panel.
3. **Select Save and continue** (保存并继续). Sign in to the selected platform if prompted. Review any system changes before approving them. When the guide reaches the playback step, leave the bridge running and return to your DJ app.
4. **To quit**, right-click the macOS Dock icon and select **Quit**, or right-click the Windows tray icon and select **Quit DJ Streaming Bridge**. For troubleshooting, use **Export logs to desktop** at the top right of the panel before quitting.

### Using a proxy at the same time

We recommend turning your proxy off, and **always launch the bridge before launching your DJ app**. If you need both, follow these steps or give an AI assistant your **OS, proxy app name and these instructions** and ask for the exact settings. Keep subscription links, keys and account details private.

1. Add `localhost`, `127.0.0.1`, `::1` and the domains for your active slots below to the proxy bypass list. The native VirtualDJ plugin only needs the first three entries.
2. In TUN mode, exclude your DJ app and DJ Streaming Bridge from the tunnel if supported. If the proxy handles DNS, enable system `hosts` lookup and exclude the listed domains from Fake IP and remote resolution. A `DIRECT` rule can still return a virtual address.
3. Save and reload the proxy configuration. Restart the bridge, wait for it to start, then reopen the DJ app and play a track. If the issue persists, try again with TUN off.

<details>
<summary>Domains by active slot</summary>

- For TIDAL, add `api.tidal.com`, `auth.tidal.com`, `login.tidal.com`, `resources.tidal.com`, `listen.tidal.com` and `offer.tidal.com`. For rekordbox, also add `cloud.kuvo.com`.
- For SoundCloud, add `api.soundcloud.com`, `api-partners.soundcloud.com` and `secure.soundcloud.com`.

See the [macOS proxy settings](https://support.apple.com/guide/mac-help/mchlp2591/mac), [Windows proxy settings](https://support.microsoft.com/en-us/windows/use-a-proxy-server-in-windows-03096c53-0554-4ffe-b6ab-8b1deee8dae1) and [Mihomo DNS settings](https://wiki.metacubex.one/config/dns/).

</details>

---

## Control Panel Tour

### 1. Connect your first library

The guide takes you through choosing an app, picking a library, connecting it and trying a track. Start with one platform or select 连接两个曲库或指定账号 for two libraries or specific accounts. The screenshots use example data.

<p align="center">
  <img src="docs/assets/panel-wizard.png" alt="Choose a DJ app from the scan results" width="94%" />
</p>

### 2. Find a track in your DJ app

- **VirtualDJ** uses a native plugin and skips certificate and gateway setup. Restart VirtualDJ after installing it. Select **Online Music → DJMusicBridge** in the sidebar. Even if you see `0 Songs`, type a title or artist in the search field above the track list. Drag a result onto a deck and press Play.
- **djay, Serato, rekordbox and Cross DJ (macOS only)** require one more step on first use. Open the TIDAL or SoundCloud entry you chose and select **Log in** in the DJ app. Cross DJ uses the SoundCloud entry; the other three can bind a different library to each entry. Home shows which one to open.

Once you have saved a connection, the panel opens on Home (首页). Select an app to see its libraries, accounts and next action. Use 更改曲库 to change its libraries. If a plugin is missing, add it back and select 重新加载曲库 to reuse the saved connection.

<p align="center">
  <img src="docs/assets/panel-slots-b2b.png" alt="Home shows two VirtualDJ libraries, their accounts and where to search" width="94%" />
</p>

### 3. Manage accounts and playback quality

Music accounts (音乐账号) lists the current account for each platform and the apps that use it. Select 管理已保存的账号 to switch accounts. For a back-to-back set, open 首页 → 更改曲库 → 指定账号与合并歌单. Choose playlist sources and a playback account for each entry.

<p align="center">
  <img src="docs/assets/panel-accounts.png" alt="Music accounts and their linked DJ apps" width="94%" />
</p>

<details>
<summary>See how merged playlists work for B2B sets</summary>

<img src="docs/assets/b2b-routing.svg" alt="Playlist sources and playback accounts" width="94%" />
</details>

Open 设置与帮助 → 播放音质 to choose lossless, high or standard quality. Changes take effect on the next track. Settings and help also includes plugins, connection checks, cache management and system recovery.

### 4. Section Routing & Custom Feed Plugins (New in v1.2)

Open the **板块编排** (Sections) tab in the Control Panel to map individual sidebar sections globally or per DJ app across any installed plugins:

- **Four routing modes**: single source, ordered fallback, bounded deduplicated merge, or virtual read-only subfolders.
- **Cross-provider playback & local folders**: Tracks pulled from secondary or local-folder plugins play directly under their own provider account and cache scope without changing existing primary Hot Cue IDs.
- **Persistent metadata-only matching**: For metadata-only feed plugins (custom charts, genre feeds, or radio scripts without audio streams), choose a playback target provider. Exact matches are locked into local SQLite storage and reused instantly on subsequent loads, with live 5-item preview and one-click rematch in the panel.
- **Ready-to-run examples**: Copy [examples/local-folder-plugin.js](examples/local-folder-plugin.js) or [examples/custom-feed-plugin.js](examples/custom-feed-plugin.js) into `plugins/` to try or customize them right away.

On each load the bridge checks the format, bitrate and sample rate of the returned audio. A 320 kbps request that yields a 128 kbps file follows the 128 kbps policy. To play lossy sources below 320 kbps, select standard quality or allow lower bitrates. Both settings apply to all catalogs.

The SoundCloud slot in djay can play 44.1 kHz MP3 directly. Both djay and Serato can use compatible AAC-LC M4A files repackaged as HLS with the audio frames intact. The bundled tools handle HE-AAC to AAC-LC conversion, MP3 resampling and FLAC to AAC conversion.

---

## FAQ & Safe Cleanup

- **How do I restore my system?** Open 设置与帮助 → 本机连接 and select **Stop gateway and restore hosts** or quit the app from the menu bar / system tray — changes roll back automatically. Even if the app crashes, run the standalone backup script `紧急还原系统网络.command` (macOS) or `紧急还原系统网络.bat` (Windows) beside the app to restore `hosts` and DNS immediately.
- **Will this touch Clash / Stash / system proxies?** Never. Active proxy settings remain untouched.
- **Why are no third-party music plugins bundled?** This repository only ships the neutral open-core bridge; drop your own plugins into `plugins/`.

---

## Developer Documentation

Looking for the 3-layer system architecture, plugin authoring contract, local HTTP APIs, native build scripts, or automated test matrix?

👉 **[Developer Documentation (English)](docs/developer.en.md)** · **[完整开发文档（中文）](docs/developer.md)** · **[Public Host Specification](docs/plugin-host.md)**

---

## License

The following [MPL-2.0](LICENSE) Exhibit A notice applies to the project's own source files for the public DJ Streaming Bridge host.

> This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Independently developed library plugins in separate files may use their own licenses if they contain no MPL-covered code from the host. The public repository and official core packages exclude private plugins.

Third-party components retain their own licenses. Official core packages run the [FFmpeg](https://ffmpeg.org/legal.html) tools `ffmpeg` and `ffprobe` as separate programs under LGPL 2.1+ and use [LAME](https://lame.sourceforge.io/) (LGPL) for MP3 encoding. See `THIRD-PARTY-NOTICES.txt` and `licenses/` in the package for notices and license texts. Download the matching `DJ-Streaming-Bridge-v<version>-<date>-<commit>-sources.tar.gz` alongside the application ZIP for the host, media sources and build scripts.

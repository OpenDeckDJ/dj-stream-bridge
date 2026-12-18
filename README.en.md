<div align="center">

<img src="docs/assets/hero-banner.svg" alt="DJ Music Bridge Banner" width="100%" />

# DJ Music Bridge

**Connect djay Pro, Serato DJ Pro, rekordbox, and VirtualDJ to pluggable online music libraries — cleanly and natively.**

[![语言: 简体中文](https://img.shields.io/badge/语言-简体中文-31384a?style=flat-square)](README.md)
[![Language: English](https://img.shields.io/badge/Language-English-e2a34a?style=flat-square)](README.en.md)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-8fbf8a?style=flat-square)](#quick-start)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.13-3c873a?style=flat-square)](#quick-start)

[简体中文](README.md) · **English** · [Developer Docs](docs/developer.en.md)

</div>

---

## What Is DJ Music Bridge?

**DJ Music Bridge** is a local bridge and visual control panel that lets your favorite DJ software browse and play pluggable music libraries inside its native interface:

- **Native DJ Workflow**: Keep your familiar search bar, playlists, waveforms, Hot Cues, and deck controls.
- **Pluggable by Design**: This repository ships only the neutral open-core host — drop any single-file library plugin into `plugins/` and it appears automatically.
- **Beginner-Friendly & Reversible**: Built-in visual Control Panel, pure-Node local CA, **automatic gateway startup** and automatic `hosts` rollback on exit.

| DJ Software | Integration | Independent Dual Slots | Audio Delivery | macOS | Windows |
| --- | --- | :---: | --- | :---: | :---: |
| **djay Pro** | Local `:443` Gateway | ✅ | Lossless FLAC / 320k passthrough | ✅ | ✅ |
| **Serato DJ Pro** | Local `:443` Gateway | ✅ | Auto LC-AAC / HLS adaptation | ✅ | ✅ |
| **rekordbox 7** | Local `:443` Gateway | ✅ | FLAC / MP3 passthrough | ✅ | ✅ |
| **VirtualDJ Pro** | **Native C++ Plugin** (no CA cert, no `hosts` edit) | ✅ | Native Range streaming | ✅ | ✅ |

---

## Quick Start

> **Release bundles include Node.js, FFmpeg and FFprobe** — running directly from source requires [Node.js 22+](https://nodejs.org/) with zero `npm install`.

1. **Download & Launch**:
   - **macOS**: Extract `DJ-Music-Bridge-macOS-arm64.zip`, drag **`DJ Music Bridge.app`** to Applications, and double-click to launch (first run on unsigned build: right-click → **Open**).
   - **Windows**: Extract `DJ-Music-Bridge-Windows-x64.zip` and double-click the single-file **`DJ Music Bridge.exe`** (lives cleanly in the system tray).
2. **Add Your Library Plugin(s)**: Click **Open Plugins Folder** in the Control Panel or menu bar / system tray, drop your plaintext plugin file(s) (`*.js`), and click Refresh.
3. **Finish setup**, sign in to your library and save the slot bindings. Approve the domain list once. The bridge starts when ready after you reopen the panel or sign in. Respond to any OS permission prompts. Use **Retry** if startup fails.
4. **To quit**, right-click the macOS Dock icon and select **Quit**, or right-click the Windows tray icon and select **Quit DJ Music Bridge**. For troubleshooting, use **Export logs to desktop** at the top right of the panel before quitting.

### Using a proxy at the same time

We recommend turning your proxy off. If you need both, follow these steps or give an AI assistant your **OS, proxy app name and these instructions** and ask for the exact settings. Keep subscription links, keys and account details private.

1. Add `localhost`, `127.0.0.1`, `::1` and the domains for your active slots below to the proxy bypass list. The native VirtualDJ plugin only needs the first three entries.
2. In TUN mode, exclude your DJ app and DJ Music Bridge from the tunnel if supported. If the proxy handles DNS, enable system `hosts` lookup and exclude the listed domains from Fake IP and remote resolution. A `DIRECT` rule can still return a virtual address.
3. Save and reload the proxy configuration. Restart the bridge, wait for it to start, then reopen the DJ app and play a track. If the issue persists, try again with TUN off.

<details>
<summary>Domains by active slot</summary>

- For TIDAL, add `api.tidal.com`, `auth.tidal.com`, `login.tidal.com`, `resources.tidal.com`, `listen.tidal.com` and `offer.tidal.com`. For rekordbox, also add `cloud.kuvo.com`.
- For SoundCloud, add `api.soundcloud.com`, `api-partners.soundcloud.com` and `secure.soundcloud.com`.

See the [macOS proxy settings](https://support.apple.com/guide/mac-help/mchlp2591/mac), [Windows proxy settings](https://support.microsoft.com/en-us/windows/use-a-proxy-server-in-windows-03096c53-0554-4ffe-b6ab-8b1deee8dae1) and [Mihomo DNS settings](https://wiki.metacubex.one/config/dns/).

</details>

---

## Control Panel Tour

### 1. Four-Step Setup Wizard (Auto-Detects Local DJ Apps)

Automatically scans installed DJ apps on macOS and Windows with version and live status badges. Pure **VirtualDJ Pro** setups skip CA trust automatically.

<p align="center">
  <img src="docs/assets/panel-wizard.png" alt="Four-Step Setup Wizard" width="94%" />
</p>

### 2. One-Click 443 Gateway · Global Audio Quality · B2B Multi-Account & VIP Delegation

- **One-Click 443 Gateway**: Issues on-demand local certs and managed `hosts` for your active slots; stops and rolls back cleanly when you quit.
- **Global Audio Quality**: Pick **Lossless (FLAC)**, **Extreme (320k)**, or **Standard** once for all DJ apps (overriding individual DJ app toggles on the very next track).
- **B2B Multi-Account Matrix**:
  - **VIP Delegation**: Browse a friend's playlists while streaming lossless audio through your VIP account.
  - **Merged B2B Playlists**: Check multiple accounts on one slot to merge and deduplicate playlists with `[Account Name]` prefixes.
  - **Independent Dual Slots**: Bind two slots to different accounts of the same provider or mix providers freely with instant hot-reload.

<p align="center">
  <img src="docs/assets/panel-slots-b2b.png" alt="443 Gateway, Global Audio Quality & B2B Slots" width="94%" />
</p>

<p align="center">
  <img src="docs/assets/b2b-routing.svg" alt="B2B Multi-Account & VIP Delegation Matrix" width="94%" />
</p>

### 3. Shared Multi-Account Vault & Startup Cookie Verification

Save multiple accounts per provider and share them across every DJ app; cookies are verified and auto-refreshed at startup.

<p align="center">
  <img src="docs/assets/panel-accounts.png" alt="Shared Multi-Account Vault" width="94%" />
</p>

---

## FAQ & Safe Cleanup

- **How do I restore my system?** Click **Stop Gateway & Restore hosts** in the panel or quit the app from the menu bar / system tray — changes roll back automatically. Even if the app crashes, run the standalone backup script `紧急还原系统网络.command` (macOS) or `紧急还原系统网络.bat` (Windows) beside the app to restore `hosts` and DNS immediately.
- **Will this touch Clash / Stash / system proxies?** Never. Active proxy settings remain untouched.
- **Why are no third-party music plugins bundled?** This repository only ships the neutral open-core bridge; drop your own plugins into `plugins/`.

---

## Developer Documentation

Looking for the 3-layer system architecture, plugin authoring contract, local HTTP APIs, native build scripts, or automated test matrix?

👉 **[Developer Documentation (English)](docs/developer.en.md)** · **[完整开发文档（中文）](docs/developer.md)** · **[Public Host Specification](docs/plugin-host.md)**

---

## License

The following [MPL-2.0](LICENSE) Exhibit A notice applies to the project's own source files for the public DJ Music Bridge host.

> This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Independently developed library plugins in separate files may use their own licenses if they contain no MPL-covered code from the host. The public repository and official core packages exclude private plugins.

Third-party components retain their own licenses. Official core packages run the [FFmpeg](https://ffmpeg.org/legal.html) tools `ffmpeg` and `ffprobe` as separate programs under LGPL 2.1+ and use [LAME](https://lame.sourceforge.io/) (LGPL) for MP3 encoding. See `THIRD-PARTY-NOTICES.txt` and `licenses/` in the package for notices and license texts. Download the matching `DJ-Music-Bridge-<commit>-sources.tar.gz` alongside the application ZIP for the host, media sources and build scripts.

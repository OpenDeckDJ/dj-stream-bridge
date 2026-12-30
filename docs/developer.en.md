# Developer Documentation

[Back to README](../README.en.md) · [中文开发文档](developer.md) · [Public Host Spec](plugin-host.md)

---

## 1. Repository Layout & Layer Boundaries

<p align="center">
  <img src="assets/architecture.svg" alt="DJ Streaming Bridge Three-Layer Architecture" width="100%" />
</p>

The repository separates the **open-core neutral plugin host** from the **full streaming bridge extension**, so directory boundaries directly match distribution boundaries:

```text
dj-streaming-bridge/
├── cli.js                    # Single CLI entrypoint (default host / panel / host / --restore / --uninstall / route)
├── src/
│   ├── host/                 # Standalone open-core plugin host (exported by directory via scripts/export-public.sh)
│   │   ├── index.js          # :17650 host lifecycle & hot-reload
│   │   ├── plugins.js        # Single-file plugin discovery, validation & registration
│   │   ├── transport.js      # Generic HTTP transport & cross-platform state paths
│   │   ├── bindings.js       # Client & slot binding snapshots
│   │   ├── router.js         # Loopback socket-owner router (via routepeer)
│   │   ├── slots.js          # /v1/slots HTTP routing
│   │   ├── entries.js        # Declarative entry registry, verified client sections & on-demand network plan
│   │   ├── section-routes.js # shared/section-routes.json store with hot-reload
│   │   ├── catalog/          # formats, serato-ids, feeds, feed-matcher, audio-file, read/write/cache, online-source, source-ids, playback, media, audio-settings
│   │   ├── accounts/         # login-flows, slot-accounts (B2B multi-account & VIP delegation)
│   │   ├── panel/            # server.js, controller.js, public/{index.html,app.js,style.css}
│   │   └── system/           # integration, certificates (pure-Node CA), recovery, installed-clients
│   └── bridge/               # Full bridge extension (:443 gateways + shared accounts + managed hosts)
│       ├── index.js          # Unified :17650 + :443 startup & IPv6/peer resolver
│       ├── service.js        # Shared service & AsyncLocalStorage account/slot context
│       ├── accounts/         # store (SQLite-locked multi-account), auth, connect (slot login broker), verify
│       ├── gateways/         # server, adapters, controller, shared, tidal, soundcloud, kuvo, upstream
│       └── system/           # hosts.sh, rollback-hosts.js (runtime system helpers)
├── native/
│   ├── routepeer/            # Go loopback socket-owner helper (with build.js)
│   ├── virtualdj/            # C++ VirtualDJ OnlineSource plugin (with build.js)
│   ├── macos-netext/         # Reserved scaffold: macOS Network Extension transparent proxy
│   └── windows-network/      # Reserved scaffold: Windows WFP redirect headers & design notes
├── examples/                 # Ready-to-run plugin templates: local-folder-plugin.js & custom-feed-plugin.js
├── plugins/                  # Gitignored: strictly one self-contained *.js file per music provider
├── scripts/                  # export-public.sh, package-release.js, validate-plugin.js
└── test/                     # test/host/ (runs in public export too) & test/bridge/ (gateways, accounts, rollback)
```

### Request Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant DJ as DJ App (djay / Serato / rekordbox / VDJ)
    participant Net as Loopback (:443 HTTPS / :17650 HTTP)
    participant Peer as routepeer + Token/UA Detection
    participant Bridge as Unified Host (bindings + slot-accounts)
    participant Plugin as Single-File Plugin (plugins/*.js)

    DJ->>Net: Library / Search / Playback request
    Net->>Peer: Identify calling DJ app & slot (client, slot)
    Peer->>Bridge: Enter AsyncLocalStorage slot context
    alt Client unbound or slot set to null
        Bridge-->>DJ: Transparently passthrough to original upstream
    else Bound to a music plugin
        Bridge->>Plugin: Library read → slot library account(s) (single or B2B merged)
        Plugin-->>Bridge: Normalized catalog + HTTPS-proxied covers
        DJ->>Bridge: Deck load / Range stream request
        Bridge->>Plugin: resolvePlayback → slot VIP playback account + global quality
        Plugin-->>DJ: Client-compatible audio stream (206 Range + cache)
    end
```

---

## 2. Client Adaptation & Safety Guarantees

1. **VirtualDJ Pro Native Plugin (Zero System Mutation)**: `DJMusicBridge.bundle` / `DJMusicBridge.dll` talks directly to `http://127.0.0.1:17650` — no CA trust, no `hosts` edits.
2. **Managed `:443` Gateway (djay / Serato / rekordbox)**:
   - **Zero-Module = Zero-Interception**: `src/host/entries.js` issues certs and managed `hosts` strictly for active bound domains; unbound clients or `null` slots pass through transparently.
   - **Pure-Node Certs & Exact Rollback**: `src/host/system/certificates.js` needs no `openssl` binary; managed `hosts` lines carry a unique `session UUID` and roll back cleanly on exit or `npm run restore` without modifying proxy configs.
3. **Per-Client Media & Protocol Notes**:
   - **djay Pro**: TIDAL slot delivers direct MP3 or full seekable FLAC (`Content-Length` + `206 Range`); SoundCloud slot serves relative ByteRange HLS.
   - **Serato DJ Pro**: TIDAL slot delivers FLAC / LC-AAC `.m4a`; SoundCloud slot delivers fMP4 HLS; `myserato` / `sera.to` always pass through transparently.
   - **rekordbox 7**: TIDAL login exchanges via 3 `cloud.kuvo.com` `ex_access_token/tidal*` endpoints (with non-empty JWT `cuk`); `src/bridge/gateways/kuvo.js` intercepts only those 3 paths and transparently proxies all other `cloud.kuvo.com` requests (including `rekordboxAgent`); SoundCloud slot delivers Direct MP3.
4. **Shared Cross-Process Configs**:
   - `shared/audio-settings.json`: global quality (`lossless` / `exhigh` / `standard`) & client quality override, live-shared across panel, `:17650`, and `:443`.
   - `shared/slot-accounts.json`: per `<client>:<slot>` `{libraryProfileIds, playbackProfileId, mergeLabel}` for B2B merged playlists and VIP playback delegation with isolated audio cache buckets.
   - `shared/section-routes.json`: per `<client>:<slot>:<section>` (with `*:<slot>:<section>` global default) routing config supporting `mode` (`single` / `fallback` / `merge` / `subfolders`), ordered `sources`, `dedupe`, `labelPrefix`, `limitPerSource`, and `matchProvider`.
   - `shared/feed-matches.sqlite`: persistent metadata pre-resolution store keyed by `(source_provider, source_raw_id, target_provider)` so matched metadata-only tracks load with zero redundant search calls.

---

## 3. Single-File Plugin Contract

Drop one plaintext UTF-8 CommonJS file (≤ 512 KiB, no NUL bytes, **zero companion files**) into `plugins/<name>.js`:

```js
module.exports = {
  name: 'my-provider',          // Must match filename (2–32 lowercase alphanumeric/hyphen chars)
  displayName: 'My Library Plugin',
  authKind: 'cookie',           // 'cookie' | 'session'
  chartPlaylistId: null,        // Optional chart playlist ID
  localApi: false,              // Set true only if the plugin needs an external :3000 API

  // Optional: startup verification & auto-refresh exported directly on the plugin
  async verifyCookie(cookie) { return {ok: true, uid: '1', nick: 'DJ'}; },
  async refreshCookie(cookie) { return {ok: false, invalid: true, reason: 'Please sign in again'}; },

  // Optional: QR / cookie auth handler; shared helpers are injected via helpers.auth
  createAuth({api, accounts, helpers}) { /* ... */ },

  createProvider(api, {cookieProvider} = {}) {
    return {
      searchTracks: async (query, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      getTrack: async (id) => ({provider: 'my-provider', id, title: '', artists: [], album: {}, durationMs: 0}),
      getUserPlaylists: async (uid, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      getPlaylistTracks: async (id, {limit, offset, signal}) => ({items: [], total: 0, limit, offset}),
      resolvePlayback: async (id, {authenticated, level, allowLow}) => ({url: '', format: 'flac', mimeType: 'audio/flac', bitrate: 999000}),
      // Local audio files are also supported:
      // return { localFile: '/abs/path/track.flac', format: 'flac', mimeType: 'audio/flac' }
      // The host always CoW-clones local files into temp cache before inspection/remux and never moves or deletes originals.

      // Optional (v1.2): expose custom section feeds (feed-only plugins may omit searchTracks & resolvePlayback)
      listFeeds: async () => ([
        {id: 'daily', title: 'Daily Picks', kind: 'tracks', group: 'Discovery', auth: 'none', metadataOnly: false},
        {id: 'sets', title: 'Custom Sets', kind: 'collections', group: 'Playlists', auth: 'none'},
      ]),
      readFeed: async (feedId, {uid, limit, offset, cursor, childId, seedTrack, signal}) => ({
        items: [],
        total: 0,
        nextCursor: null,
      }),
      // Optional: searchPlaylists / getPlaylist / getLikedTracks / createPlaylist / updatePlaylist / deletePlaylist / addPlaylistTracks / removePlaylistTracks
    };
  },
};
```

> **v1.2 Extensibility Notes**:
> 1. **Built-in Feeds**: Without editing existing plugins, the host automatically synthesizes `builtin:liked`, `builtin:chart`, `builtin:playlists`, and `builtin:curated` for any plugin implementing those methods.
> 2. **Cross-Provider ID & Cache Isolation**: Primary provider track IDs and existing Hot Cues stay untouched. Tracks routed from secondary plugins receive isolated IDs and play under their owning provider's account and cache directory.
> 3. **Read-Only Virtual Collections**: Collections emitted by `subfolders` or `collections` feeds are strictly read-only; mutation endpoints return `403 readonly_collection` without touching cloud playlists.
> 4. **Persistent Metadata Matching**: Feeds declaring `metadataOnly: true` resolve against `matchProvider` with bounded concurrency (`score >= 0.95`) and persist locked matches in `shared/feed-matches.sqlite`.
> 5. **Starter Templates**: See [examples/local-folder-plugin.js](../examples/local-folder-plugin.js) and [examples/custom-feed-plugin.js](../examples/custom-feed-plugin.js).

```bash
npm run validate:plugin -- ./plugins/my-provider.js
npm run validate:plugin -- ./examples/local-folder-plugin.js
npm run validate:plugin -- ./examples/custom-feed-plugin.js
./scripts/export-public.sh /path/to/empty-dir --verify
```

### Serato SoundCloud HLS fallback

When FFmpeg is unavailable, the host passes `preferAac: true` to `resolvePlayback` if the object returned by `createProvider` sets `supportsAac: true`. Request native AAC at the selected quality and report the actual format, bitrate and preview status. Other providers receive the usual options. The host also inspects M4A files returned without a preference. Prewarming and playlist requests share the same job.

`src/bridge/gateways/aac-fmp4.js` accepts complete, unencrypted HTTP(S) downloads with one mono or stereo AAC-LC track, one `mdat`, 32-bit `stco` offsets and contiguous chunks. Each frame spans 1,024 samples except for an optional short final frame. The index can precede or follow the audio and can be up to 8 MiB. The remuxer preserves a single normal-speed edit and encoder priming. It generates an initialization section and byte ranges following [RFC 8216 §3.3](https://www.rfc-editor.org/rfc/rfc8216.html#section-3.3). Native AAC uses `stream-aac.m4s`, while FFmpeg uses `stream.m4s`. Preview, protected and unsupported files cannot populate the remux cache. Look for `remux` in diagnostics.

If the AAC format is unsupported or its bitrate is too low, the host checks for a complete FFmpeg playlist and media file in the same playback account and quality scope. Reuse requires a fresh, full-track playback source that passes the normal bitrate check.

---

## 4. CLI, Builds & Automated Testing

```bash
# Runtime & Maintenance
node cli.js panel [--port 0] [--no-open]   # Launch visual Control Panel + :17650 host
node cli.js                                # Launch headless :17650 host from bindings.json
node cli.js host --cert PEM --key KEY      # Launch headless unified :17650 + :443 host
node cli.js --restore                      # Roll back managed hosts & session changes
node cli.js --uninstall [--purge-data]     # Uninstall managed CA & VDJ plugin and restore system
node cli.js route --list-apps              # Print detected local DJ installations

# Native Builds, Packaging & Tests
npm run build:router                       # Build Go loopback helper routepeer
npm run build:virtualdj                    # Build C++ VirtualDJ plugin (.bundle / .dll)
npm run package:release                    # Package turnkey release bundle into dist/
npm test                                   # Run all test/host + test/bridge suites (incl. routepeer & VirtualDJ C++ D01–D13)
```

### Release bundles and corresponding source

The public host uses [MPL-2.0](../LICENSE). Independent catalog plugins are distributed separately. The host runs FFmpeg and FFprobe in separate processes. The binaries are built from FFmpeg 8.1.4 and LAME 3.100. See the bundled `THIRD-PARTY-NOTICES.txt` and `licenses/` for terms and build options.

1. Package from a clean Git checkout with all changes committed. Use Xcode Command Line Tools on macOS. On Windows x64, install the MSYS2 UCRT64 packages listed in [CI](../.github/workflows/catalog-router.yml) and run `bash scripts/build-media.sh win32-x64` in UCRT64 first. Both platforms require Node.js 22.13+, Go, CMake and the native plugin's C++ toolchain.
2. Run `npm run package:release`. The initial media build downloads and verifies the source archives. Packaging tests MP3, FLAC, AAC and HLS using the staged Node.js, FFmpeg and FFprobe. Distribute the application ZIP (`DJ-Streaming-Bridge-v<version>-<date>-<os>-<arch>.zip`) and the matching `DJ-Streaming-Bridge-v<version>-<date>-<commit>-sources.tar.gz` together from `dist/`.
3. To rebuild the media tools, extract the source bundle and run `bash scripts/build-media.sh` at its root. Original archives are included under `.cache/media/sources/`. To modify or relink the tools, apply patches after the extraction step in the script, adjust the build or linker options and rebuild. Copy the tools from `.cache/media/<platform>-<arch>/` alongside Node.js in the application runtime. Re-sign a modified macOS app.

---

## 5. Related Documentation

- [Public Host & OnlineSource HTTP v1 Specification](plugin-host.md)
- [VirtualDJ C++ Native Plugin Build Guide](../native/virtualdj/README.md)
- [macOS Network Extension Scaffold](../native/macos-netext/README.md) · [Windows WFP Scaffold](../native/windows-network/README.md)

# DJ Streaming Bridge · 本机曲库插件宿主

这个命令行程序为主动访问本机曲库的客户端分配插件。它按 TCP 连接的发起进程选择应用配置，再按插槽选择曲库。普通联网、系统代理、hosts、证书和 DJ 软件安装目录都保持原样。原版软件内置的远端服务需要另行接入。

## 启动

使用 Node.js 22.13 或更新版本。解压含本机架构程序的包后，在目录中运行 `node cli.js` 或 `npm start`。源码构建需要 Go 1.21 或更新版本，macOS 还需要 Xcode 命令行工具，执行 `npm run build:router`。测试用 `npm test`。

1. 空目录下启动会提示未安装插件并退出。将可信的本地插件放在 `plugins/`。程序从文件名识别候选插件，未绑定时不会执行代码。
2. 在程序目录创建 `bindings.json`。若使用已有的 `BRIDGE_STATE_DIR` 环境变量，则插件目录、绑定文件和运行数据都放在该目录下。
3. 启动后，用登记的客户端访问程序输出的回环地址。默认端口为 17650。按 Ctrl+C 退出。保存 `bindings.json` 后不必重启：宿主监听配置所在目录，把 150 毫秒内的重复通知合并成一次重载，校验通过后整份替换当前快照。校验失败、文件暂时缺失或新插件初始化失败时，继续使用上一份快照，已经开始的音频响应会发送到结束。

```json
[
  {"client":"djay","slots":{"one":"amber","two":null}},
  {"client":"serato","slots":{"one":"blue","two":"amber"}}
]
```

示例中的 `amber` 和 `blue` 分别指向本机的 `plugins/amber.js` 和 `plugins/blue.js`。文件名去掉扩展名后须与插件导出名一致，长度为 2 至 32 个字符，使用小写英文字母、数字、短横线，首位为字母或数字。插槽名由接入端约定，长度为 1 至 32 个字符。展示顺序固定为 `one`、`two`，其余插槽按名称的 ASCII 顺序排列。未设置或设为 `null` 的插槽不出现在插槽表里，访问它们返回 404。字符串 `null`、空字符串和未声明的字段都会使整份配置无效。已登记的应用即使插槽为空，仍然可以读取空表；没有写进配置的应用会被拒绝。监听已经启动之后，写成 `[]` 或把插槽清空会卸下绑定，进程继续监听。同一插件被多个应用使用时只初始化一次。未写进配置的插件文件不会执行。

每款应用只写一行配置。`djay` 和 `serato` 可自动查找安装位置。`rekordbox`、`traktor` 和自定义安装位置需要在该行添加 `executable`，填写可执行文件绝对路径。两个应用不能登记同一可执行文件。程序按客户端真实进程识别，请让客户端直接访问回环地址。通过代理连接时看到的是代理进程。

## 插件与请求

插件为不超过 512 KiB 的 UTF-8 CommonJS 源码，运行权限与当前用户相同。只安装自己信任的代码。插件导出 `name` 和同步工厂 `createProvider(api, options)`，同一插件在一次启动中初始化一次。工厂返回的对象至少实现 `searchTracks(query, {limit, offset})`。插件自行按需访问授权曲库，也可使用 `api.getPublic(path, params)` 访问本机曲库 API。默认地址是 `http://127.0.0.1:3000`，可用环境变量 `BRIDGE_CATALOG_API` 覆盖。只有插件显式导出 `localApi: true` 时，宿主才会在开始监听前探测该地址。探测失败会打印明确错误，以非零状态退出，并且不会开始监听，也不会打印监听地址。未导出该标志的插件不会被探测。公开宿主自己不保存账号。调用方可以注入账号查询；个人曲库和播放共用这一次解析结果。没有注入、也没有账号回调时，个人曲库保持 404，播放按未登录处理。首次启动时，初始化抛错的插件会被跳过并记入日志，其余绑定继续启动；全部绑定失效时启动失败。运行中的热重载改为整份事务：任一新插件初始化失败，就保留原来的快照。

`GET /v1/slots` 返回当前进程可用的插槽和插件名。下列路径均以 `/v1/slots/one` 为例。

| 路径 | 功能 |
| --- | --- |
| `/capabilities` | 查询搜索、曲目、歌单、个人歌单、喜欢曲目和音频是否可用。`userPlaylists` 与 `likedTracks` 为布尔值；响应不包含写入能力 |
| `/search/tracks?query=mix`、`/search/playlists?query=mix` | 调用 `searchTracks`、`searchPlaylists`。不带 `view=source` 时保持原有客户端投影，分页字段为 `totalNumberOfItems` |
| `/me/playlists`、`/me/liked` | 调用方传入账号回调时，分别调用 `getUserPlaylists`、`getLikedTracks`。分页字段是 `totalNumberOfItems`：`null` 表示总数未知，不会改写成当前页条数；确认没有内容时为 `0`。未传入账号回调时返回 404 |
| `/playlists/{id}`、`/playlists/{id}/items` | 调用 `getPlaylist`、`getPlaylistTracks`，读取详情与分页曲目 |
| `/tracks/{id}` | 用搜索返回的客户端 ID 回查 `getTrack` |
| `/tracks/{id}/source`、`/tracks/{id}/audio` | 由 `resolvePlayback` 提供音源。前者省略 URL，后者支持 HEAD 和字节范围，试听校验需要 ffprobe |

曲目包含 `provider`、`id`、`title`、`artists`、`album`、`durationMs`。插件的原始 ID 只在该插件内使用。客户端应保存返回的曲目和歌单编号，路径参数使用 URL 编码。数字编号映射写入 `.state/`，切回原插件后可以继续使用。在线曲库协议里的 `uniqueId` 在绑定不变时跨重启仍然有效；进程内的播放实例不会跨重启保留。完整的本地测试样例见 `test/host/plugin-host.test.js` 与 `test/host/online-source.test.js`。

### 安全提示与自动绑定

- **请不要随意加载未知来源的插件**：插件为明文 CommonJS 代码，运行权限与当前系统用户相同。在控制面板选择或拖入 `.js` 插件后，系统会先静态提取插件元信息与声明的虚拟主机域名并弹出确认提示。
- **用户确认后自动写入 `bindings.json`**：确认加载后，控制面板会自动为已检测到的 DJ 软件写入绑定，无需手工编辑配置文件：
  - 普通曲库插件优先自动填入空闲的 `one` / `two` 槽位；若两个常用槽位均已占用，则分配独立的辅助槽位（`ext-<插件名>` 或 `vhost-<插件名>`），不覆盖现有曲库绑定。
  - 纯虚拟主机插件（仅声明 `virtualHosts` 且无曲库播放/歌单能力，或显式声明 `virtualHostOnly: true`）自动绑定到辅助槽位 `vhost-<插件名>`，不占用曲库槽位，也不出现在在线曲库 `GET /v1/slots` 列表中；可在控制面板的「设置与帮助 → 曲库插件」里随时停用或重新启用。

### 虚拟主机（`virtualHosts`，可选）

插件可以额外导出 `virtualHosts`（或在 `createProvider()` 返回对象上提供），声明若干由本机入口网关直接应答或改写的主机名；纯虚拟主机插件甚至可以省略 `createProvider()`：

```js
module.exports = {
  name: 'my-plugin',
  displayName: '自定义虚拟主机',
  virtualHosts: {
    'api.vendor.example': async (req, res, ctx) => {
      if (req.url === '/v1/status') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      // 其余路径可直接透明透传给真实上游（绕过本机 hosts，不会死循环）
      return ctx.passthrough();
    },
  },
};
```

- 键为小写完整域名（不支持通配符，且拒绝 `localhost`、`*.localhost`、`*.local`、`*.internal`、`*.home.arpa` 等本机保留域），值为 `(req, res, ctx)` 处理函数：
  - `req` / `res` 为原始 Node.js 请求与响应对象，需自行写响应；处理函数抛错时入口返回 502。
  - `ctx` 提供 `ctx.host`、`ctx.passthrough(opts)`（直接透传到真实上游）、`ctx.fetchUpstream(opts)`（绕过本机 hosts 请求真实上游，返回 `{status, headers, body, text(), json()}` 便于改写后返回）、`ctx.resolveClient()` 与 `ctx.log(msg)`。
- 虚拟主机在入口的最前面按实时绑定表动态匹配（忽略 `Host` 大小写）：命中即由已绑定的插件应答，不进入内置流媒体分发；插件热更新立即生效，解绑后立即停止应答；未命中的主机仍按原规则校验与分流，未知主机照旧 421。
- 主机名与适配器域名一起动态进入 hosts 接管与本机证书范围，仅当声明该虚拟主机的插件处于已绑定状态时生效；新增虚拟主机域名会触发域名确认并自动更新服务器证书 SAN。
- 主机名不合法、属于保留域、处理函数缺失或大小写冲突重复都会使插件校验失败，按插件无效处理。
- 虚拟主机只负责应答请求，不提供曲库目录项；纯虚拟主机插件在控制面板确认加载后会自动通过 `vhost-<插件名>` 槽位写入 `bindings.json` 并启用。请勿加载未知来源的插件，第三方或自定义插件产生的风险由使用者自行承担。

## 在线曲库协议

监听地址是 `http://127.0.0.1:17650`。`Host` 必须等于 `127.0.0.1:` 加上实际端口。缺省 `Origin` 可以接受；`Origin: null`、其它来源和 `Sec-Fetch-Site: cross-site` 返回 403 `forbidden`。只接受以单个 `/` 开头的本机路径。查询参数不能重复，也不能出现该路由没有定义的字段。`GET` 和 `HEAD` 不能带正文。登录和退出使用空正文的 `POST`。客户端身份只来自已登记进程，不能由查询、请求头或正文自行声明。

JSON 响应使用 `Content-Type: application/json; charset=utf-8`、`Cache-Control: private, no-store` 和 `X-Content-Type-Options: nosniff`。错误正文是 `{code, error}`。`code` 是稳定机器值，显示文本不能当作分支条件。常见值：400 `invalid_argument`、401 `login_required`、403 `forbidden` / `access_denied` / `playback_unavailable`、404 `slot_not_found` / `not_found` / `stale_binding`、405 `method_not_allowed`、429 `rate_limited`、501 `unsupported` / `login_unavailable` / `logout_unavailable`、502 `upstream_error`。错误正文不包含账号凭据、上游地址、堆栈或本机绝对路径。

标识使用无填充 Base64URL。`E(value)` 表示 UTF-8 文本的该编码。原始曲目和歌单编号始终按字符串处理，不能转成数字。

| 标识 | 格式 |
| --- | --- |
| 绑定 | `b1.<E(slot)>.<E(provider)>` |
| 曲目 | `t1.<E(slot)>.<E(provider)>.<E(rawTrackId)>` |
| 我喜欢 / 榜单 | `f1.<E(slot)>.<E(provider)>.liked` 或 `.chart` |
| 个人歌单 | `f1.<E(slot)>.<E(provider)>.playlist.<E(rawPlaylistId)>` |
| 歌单条目 | `i1.<E(slot)>.<E(provider)>.<E(payload)>` |

`one` 与 `amber` 的绑定标识是 `b1.b25l.YW1iZXI`。格式、版本、段数或字符不合法返回 400。格式合法但槽位或当前绑定不一致返回 404 `stale_binding`。同一提供者绑回原槽位后，原来的曲目标识恢复有效。

`GET /v1/slots/one/session` 允许匿名访问。字段为 `slot`、`bindingId`、`label`、`authenticated`、`accountRevision`、`bindingRevision` 和 `capabilities`。`one`、`two` 的显示名是 `曲库 1`、`曲库 2`，其它槽位是 `曲库 <slot>`。能力字段为 `login`、`logout`、`search`、`folders`、`userPlaylists`、`likedTracks`、`chart`、`playback`、`anonymousBrowse` 和 `writes`。`writes` 固定包含 `createPlaylist`、`updatePlaylist`、`deletePlaylist`、`addTracks`、`removeTracks`、`setTrackLiked` 六个布尔值；没有账号服务时全部为 false。未登录时 `accountRevision` 为 null。`bindingRevision` 是当前客户端该槽位的绑定代次，解绑后再绑定同一曲库也会增加。未声明匿名浏览的插件，`anonymousBrowse` 为 false。未登录时个人曲库能力仍可以是 true，真正读取时返回 401。

封面只投影 `publicCoverUrl`，或在 `coverPublic` 明确为 true 时投影普通封面字段。`coverPublic` 为 false，或普通封面没有公开声明时，`coverUrl` 为 null。内网地址和带签名的查询参数仍然丢弃。

写操作使用 `POST /playlists`、`PATCH` 或 `DELETE /playlists/{playlistId}`、`POST /playlists/{playlistId}/items`、`DELETE /playlists/{playlistId}/items/{itemId}`、`PUT` 或 `DELETE /me/liked/{trackId}`。这些请求不接受查询参数，必须带 `X-Bridge-Binding-Id`、`X-Bridge-Binding-Revision`、`X-Bridge-Account-Revision` 和 UUID v4 的 `Idempotency-Key`。修改已有歌单还要带 `If-Match`。歌单内容里的条目标识是 `i1`。个人目录、歌单页、喜欢列表和搜索分别有 60 秒、30 秒、30 秒和 15 秒的进程内快照；同一次读取会合并，写成功后相关快照会在响应返回前失效。

`POST /v1/slots/one/unbind` 使用空正文，只把当前客户端的这个槽位写成 null，其它应用、槽位和共享账号保持不变。成功响应是 `{slot, bound:false}`。`POST /v1/slots/one/logout` 仍退出共享账号，并取消该曲库的登录任务、目录缓存，以及旧账号签发的新播放读取。已经开始的音频响应可以自然结束。

`POST /v1/slots/one/login` 在已经登录时返回 200 `{authenticated:true}`，并且不新建登录流程。宿主能够提供本机交互页时返回 202 `{authenticated:false, loginUrl, pollAfterMs}`。同一槽位未完成的登录会复用当前流程。等待最长 180 秒；绑定变化后旧流程失效。没有交互登录时返回 501 `login_unavailable`。`POST /v1/slots/one/logout` 退出该槽位当前绑定的共享账号，同一提供者的其它槽位立即变为未登录，其它提供者不受影响。重复退出仍返回 200 `{authenticated:false}`。没有退出能力时返回 501 `logout_unavailable`。

`GET /v1/slots/one/folders` 把文件夹排成固定顺序：已登录且支持喜欢曲目时先放「我喜欢」，有榜单编号且能读取榜单时再放「榜单」，然后是已登录用户的个人歌单，顺序与提供者返回的顺序一致。`limit` 默认 100，范围 1–200。`offset` 默认 0。固定项占满当前页时，个人歌单总数用一次最小分页确认。`nextOffset` 在没有后续项时为 null。提供者返回空页却声明后面还有数据时，返回 502，避免调用方不停翻页。

`GET /v1/slots/one/folders/items?path=` 读取对应文件夹。曲目是扁平对象：`uniqueId`、`title`、`artist`、`album`、`coverUrl`、`durationMs`、`bpm`、`key`、`year`。多位艺人按原顺序用逗号加空格连接。封面只保留不带账号信息的 HTTP(S) 地址，否则为 null。`key` 只接受 1–24 的整数，年份只接受四位整数。列表不返回音频地址。

`GET /v1/slots/one/search/tracks?view=source&q=` 使用同一曲目分页。`q` 去掉首尾空白后须为 1–256 个 Unicode 码点，`limit` 默认 50。不带 `view=source` 的搜索保持原响应。取消搜索靠断开连接完成，不另设取消路由。连接断开后不再写 JSON，也不记成上游 502。支持取消信号的提供者会收到 `page.signal`。

`GET /v1/slots/one/stream-url?uniqueId=` 校验槽位、绑定和当前账号后创建独立播放实例。响应只有本机地址和 `mimeType`：`{url, mimeType}`。`url` 形如 `http://127.0.0.1:<实际端口>/v1/audio/<playbackId>`。上游媒体地址和凭据不会返回。每次装载使用新的播放实例，因此两个卡座可以同时播放。实例记住装载时的曲目；槽位随后改绑时，原实例继续读取原曲目，用旧 `uniqueId` 重新申请地址则返回 404 `stale_binding`。

`GET` 和 `HEAD /v1/audio/<playbackId>` 复用媒体转发。上游返回 200、206 或 416 时保持该状态，不用 200 伪造成 206。实例不存在或空闲超过 30 分钟返回 404。正在读取时不回收。客户端与创建实例时不一致返回 403。中途断开会停止上游读取。播放实例不能跨进程保留。

## VirtualDJ 在线曲库插件

可以为本机 VirtualDJ 编译一个不依赖第三方库的 OnlineSource 插件，只通过回环地址访问上面的曲库协议。在仓库根目录执行 `npm run build:virtualdj`。需要 CMake 和 C++17 编译器。macOS 生成 `native/virtualdj/build/DJMusicBridge.bundle`，Windows x64 生成 `DJMusicBridge.dll`。

安装位置：

- macOS Apple Silicon：`~/Library/Application Support/VirtualDJ/PluginsMacArm/OnlineSources`
- Windows x64：`Documents\VirtualDJ\Plugins64\OnlineSources`

把产物放进对应的 `OnlineSources` 目录后重启 VirtualDJ。插件读取 `BRIDGE_PORT`，缺省连接 `127.0.0.1:17650`。

Free 和 Home Plus 不能加载这个本地插件。这两档继续使用统一宿主的 443 入口，由宿主按已登记的客户端提供曲库，不需要把插件拷进 VirtualDJ 目录。

## 许可证

公开宿主的自有源码采用 MPL-2.0，全文见仓库根目录的 `LICENSE`。以下声明适用于这些源文件（Exhibit A）。

> This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

曲库插件如由开发者独立编写、以单独文件提供，且未包含受 MPL 保护的宿主代码，可另行授权。公开仓库和官方核心包均不包含私有插件。

第三方组件保留各自的许可条款。官方核心包使用独立运行的 `ffmpeg`、`ffprobe`（LGPL 2.1+）和用于 MP3 编码的 LAME（LGPL）。许可声明和全文见包内的 `THIRD-PARTY-NOTICES.txt` 和 `licenses/`。宿主和媒体组件的对应源码可在同一版本的发布页下载。

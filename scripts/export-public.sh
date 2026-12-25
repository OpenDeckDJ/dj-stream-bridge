#!/usr/bin/env bash
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-"$SRC/../dj-music-bridge-public"}"
mkdir -p "$DEST"
if [[ -n "$(find "$DEST" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
  echo "请使用空目录导出，保留已有文件：$DEST" >&2
  exit 1
fi
DEST="$(cd "$DEST" && pwd)"
cd "$SRC"

mkdir -p "$DEST"/{src,native/routepeer,native/virtualdj/sdk,native/virtualdj/src,scripts,test}
cp cli.js LICENSE "$DEST/"
cp docs/plugin-host.md "$DEST/README.md"
cp scripts/{build-media.sh,verify-media.js} "$DEST/scripts/"
cp -R src/host "$DEST/src/host"
cp -R test/host "$DEST/test/host"
cp -R examples "$DEST/examples"
cp native/routepeer/{go.mod,build.js,location.js,main.go,peer_darwin.go,peer_windows.go} "$DEST/native/routepeer/"
cp native/virtualdj/{CMakeLists.txt,build.js,README.md,Info.plist.in,DJMusicBridge.def} "$DEST/native/virtualdj/"
cp native/virtualdj/sdk/vdj_online_source_abi.h "$DEST/native/virtualdj/sdk/"
cp native/virtualdj/src/{json.h,json.cpp,http_client.h,http_client.cpp,catalog_client.h,catalog_client.cpp,online_source.h,online_source.cpp,plugin_entry.cpp,harness.cpp} "$DEST/native/virtualdj/src/"
printf '%s\n' 'plugins/' 'bindings.json' '.state/' 'native/routepeer/bin/' 'native/virtualdj/build/' 'node_modules/' > "$DEST/.gitignore"

node - "$DEST" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const root = process.argv[2];
const {name, version, license, type, engines, scripts} = require('./package.json');
const pkg = {name, version, license, type, engines, private: true, scripts: {
  start: scripts.start,
  panel: scripts.panel,
  restore: scripts.restore,
  'build:router': scripts['build:router'],
  'build:virtualdj': scripts['build:virtualdj'],
  'test:virtualdj': scripts['test:virtualdj'],
  test: 'node --test test/host/*.test.js',
}};
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
const restricted = /netease|网易云|qq|腾讯音乐|tidal|soundcloud|beatport|beatsource|qobuz|spotify|apple.?music|itunes|deezer|amazon.?music|youtube.?music|酷狗|酷我|虾米|music\.163\.com|-----BEGIN [^\n]*PRIVATE KEY-----/i;
const binaryAsset = /\.(png|ico|icns|woff2?)$/i;
for (const file of fs.readdirSync(root, {recursive: true})) {
  const full = path.join(root, file);
  if (!fs.statSync(full).isFile()) continue;
  if (restricted.test(file) || (!binaryAsset.test(file) && restricted.test(fs.readFileSync(full, 'utf8')))) {
    throw new Error('公开源码含平台名称或私钥，请检查 ' + file);
  }
}
JS

if [[ "${2:-}" == "--verify" ]]; then
  (cd "$DEST" && npm run build:router && npm test)
fi
echo "已导出本机曲库插件宿主到 $DEST"

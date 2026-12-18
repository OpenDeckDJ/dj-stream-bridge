#!/usr/bin/env bash
# Build both command-line tools from the source archives shipped with this release.
set -euo pipefail
cd "$(dirname "$0")/.."
cache="$PWD/.cache/media"
sources="$cache/sources"
mkdir -p "$sources"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) native=darwin-arm64; build=aarch64-apple-darwin ;;
  Darwin-x86_64) native=darwin-x64; build=x86_64-apple-darwin ;;
  MINGW*-x86_64|MSYS*-x86_64) native=win32-x64; build=x86_64-w64-mingw32 ;;
  Linux-x86_64) native=linux-x64; build=x86_64-pc-linux-gnu ;;
  *) echo 'Use macOS or a Windows x64 MinGW toolchain.' >&2; exit 1 ;;
esac
target=${1:-$native}
platform=()
case "$target" in
  darwin-arm64|darwin-x64)
    [[ $target == "$native" ]] || { echo "Run on $target to build the macOS tools." >&2; exit 1; }
    host=$build
    export MACOSX_DEPLOYMENT_TARGET=12.0
    platform=(--enable-securetransport)
    if [[ $target == darwin-x64 ]]; then platform+=(--disable-x86asm); fi
    ;;
  win32-x64)
    host=x86_64-w64-mingw32
    platform=(--target-os=mingw32 --arch=x86_64 --disable-x86asm --enable-schannel --disable-pthreads --enable-w32threads --extra-ldflags=-static)
    if [[ $native != "$target" ]]; then platform+=(--enable-cross-compile --cross-prefix="$host-"); fi
    ;;
  *) echo "Unsupported media target: $target" >&2; exit 1 ;;
esac

checksum() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

source_archive() {
  local archive="$sources/${1##*/}"
  if [[ -f $archive && $(checksum "$archive") == "$2" ]]; then return; fi
  curl -fLsS --retry 3 --connect-timeout 20 "$1" -o "$archive.part"
  [[ $(checksum "$archive.part") == "$2" ]] || { echo "Source verification failed: ${1##*/}" >&2; exit 1; }
  mv "$archive.part" "$archive"
}

source_archive https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
source_archive https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e

work=$(mktemp -d "$cache/build-$target.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
tar -xzf "$sources/lame-3.100.tar.gz"
tar -xJf "$sources/ffmpeg-8.1.4.tar.xz"
jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
if ((jobs > 8)); then jobs=8; fi
mkdir -p prefix/include/lame prefix/lib runtime/licenses
(
  cd lame-3.100
  CFLAGS='-O2 -std=gnu17' ./configure --build="$build" --host="$host" --enable-static --disable-shared \
    --disable-frontend --disable-decoder --disable-analyzer-hooks --disable-nasm --disable-dependency-tracking
  make -j"$jobs" -C libmp3lame
  cp include/lame.h ../prefix/include/lame/
  cp libmp3lame/.libs/libmp3lame.a ../prefix/lib/
  cp LICENSE ../runtime/licenses/LAME-LICENSE.txt
  cp COPYING ../runtime/licenses/LAME-COPYING.txt
  cp README ../runtime/licenses/LAME-README.txt
)
(
  cd ffmpeg-8.1.4
  ./configure --disable-autodetect --disable-everything --disable-debug --disable-doc \
    --disable-gpl --disable-version3 --disable-nonfree --disable-shared --enable-static \
    --disable-ffplay --disable-avdevice --enable-ffmpeg --enable-ffprobe --enable-libmp3lame \
    --extra-cflags=-I../prefix/include --extra-ldflags=-L../prefix/lib \
    --enable-protocol=file,pipe,http,https,tcp,tls,crypto,httpproxy \
    --enable-demuxer=mp3,flac,mov,aac,ogg,wav,aiff,matroska,ape,asf,hls,mpegts \
    --enable-decoder=mp3,mp3float,mp2,aac,aac_latm,alac,flac,vorbis,opus,ape,wmav1,wmav2,wmalossless,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_s16be,pcm_s24be,pcm_s32be,pcm_u8 \
    --enable-parser=mpegaudio,aac,aac_latm,flac,opus,vorbis --enable-bsf=aac_adtstoasc \
    --enable-encoder=libmp3lame,aac,flac --enable-muxer=mp3,flac,mp4,ipod,hls --enable-filter=aresample \
    "${platform[@]}"
  grep -q '^#define CONFIG_HTTPS_PROTOCOL 1$' config_components.h
  make -j"$jobs"
  ext=''
  if [[ $target == win32-x64 ]]; then ext='.exe'; fi
  cp "ffmpeg$ext" "ffprobe$ext" ../runtime/
  cp COPYING.LGPLv2.1 ../runtime/licenses/FFmpeg-LGPL-2.1.txt
  cp LICENSE.md ../runtime/licenses/FFmpeg-LICENSE.md
)
mkdir -p "$cache/$target"
cp -R runtime/. "$cache/$target/"
echo "Media runtime ready: $target"

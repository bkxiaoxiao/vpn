#!/usr/bin/env bash
set -euo pipefail
mobile_root="$(cd "$(dirname "$0")/.." && pwd)"
target="${1:?Usage: build-core.sh android|ios}"
core_version=1.13.21
core_commit=628cb31ffa79cffffd34c2f9cde6cae044e4fc12
cache_root="${RELAY_MOBILE_CACHE:-$mobile_root/.cache}"
mkdir -p "$cache_root"
source_root="${RELAY_SING_BOX_SOURCE:-$cache_root/sing-box}"
if [ ! -d "$source_root/.git" ]; then git clone --depth 1 --branch "v$core_version" https://github.com/SagerNet/sing-box.git "$source_root"; fi
[ "$(git -C "$source_root" rev-parse HEAD)" = "$core_commit" ] || { echo 'Unexpected sing-box source revision' >&2; exit 1; }
export GOPATH="${GOPATH:-$cache_root/gopath}"
export PATH="$GOPATH/bin:$PATH"
go install github.com/sagernet/gomobile/cmd/gomobile@v0.1.12
go install github.com/sagernet/gomobile/cmd/gobind@v0.1.12
tags=with_gvisor,with_quic,with_utls,with_clash_api,with_wireguard,badlinkname,tfogo_checklinkname0
flags="-s -w -checklinkname=0 -X github.com/sagernet/sing-box/constant.Version=$core_version"
cd "$source_root"
case "$target" in
 android)
  : "${ANDROID_HOME:?Set ANDROID_HOME to Android SDK}"
  : "${JAVA_HOME:?Set JAVA_HOME to JDK 17}"
  export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.0.13004108}"
  mkdir -p "$mobile_root/android/app/libs"
  gomobile bind -target=android/arm64,android/amd64 -androidapi=26 -javapkg=io.nekohasekai -libname=box -trimpath -tags="$tags" -ldflags="$flags" -o "$mobile_root/android/app/libs/libbox.aar" ./experimental/libbox
  ;;
 ios)
  mkdir -p "$mobile_root/ios/Frameworks"
  gomobile bind -target=ios,iossimulator -libname=box -trimpath -tags="$tags,with_low_memory" -ldflags="$flags" -o "$mobile_root/ios/Frameworks/Libbox.xcframework" ./experimental/libbox
  ;;
 *) echo 'Supported targets: android ios' >&2; exit 1;;
esac

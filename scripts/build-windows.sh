#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
v=${WPR_WINDOWS_VERSION:-$(cat VERSION)}
scripts/prepare-web.sh
if [[ ! -s third_party/opus/windows-aarch64/lib/libopus.a || ! -s third_party/opus/windows-x86_64/lib/libopus.a ]]; then
  bash third_party/build-opus-windows.sh
fi
mkdir -p dist/windows target/winres
[[ $v =~ ^[0-9]+[.][0-9]+[.][0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo "Invalid version: $v" >&2; exit 1; }
numeric=${v%%-*}
sed -e "s/@NUMERIC@/${numeric//./,},0/g" -e "s/@VERSION@/$v/g" \
  packaging/windows/app.rc.in > target/winres/app.rc
zig rc /fo target/winres/app.res target/winres/app.rc
for spec in amd64:x86_64:x64 arm64:aarch64:arm64; do
  IFS=: read -r arch triple machine <<< "$spec"
  scripts/build-runtime.sh "windows-$arch"
  "${LLVM_CVTRES:-llvm-cvtres}" "/machine:$machine" "/out:cmd/wpr-agent/icon_windows_$arch.syso" target/winres/app.res
  CGO_ENABLED=1 GOOS=windows GOARCH="$arch" CC="zig cc -target $triple-windows-gnu" \
    go build -trimpath -ldflags "-s -w -H windowsgui -extldflags=-Wl,--subsystem,windows -X github.com/CatfishW/warmpixel-remote/internal/host.Version=$v" \
    -o "dist/windows/WarmpixelRemote-$v-$arch.exe" ./cmd/wpr-agent
done

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(cat VERSION)
scripts/prepare-web.sh
if [[ ! -s third_party/opus/windows-aarch64/lib/libopus.a || ! -s third_party/opus/windows-x86_64/lib/libopus.a ]]; then
  bash third_party/build-opus-windows.sh
fi
mkdir -p dist/windows target/winres
echo '1 ICON "branding/remote.ico"' > target/winres/app.rc
zig rc /fo target/winres/app.res target/winres/app.rc
for spec in amd64:x86_64:x64 arm64:aarch64:arm64; do
  IFS=: read -r arch triple machine <<< "$spec"
  scripts/build-runtime.sh "windows-$arch"
  "${LLVM_CVTRES:-llvm-cvtres}" "/machine:$machine" "/out:cmd/wpr-agent/icon_windows_$arch.syso" target/winres/app.res
  CGO_ENABLED=1 GOOS=windows GOARCH="$arch" CC="zig cc -target $triple-windows-gnu" \
    go build -trimpath -ldflags "-s -w -H windowsgui -X github.com/CatfishW/warmpixel-remote/internal/host.Version=$v" \
    -o "dist/windows/WarmpixelRemote-$v-$arch.exe" ./cmd/wpr-agent
done

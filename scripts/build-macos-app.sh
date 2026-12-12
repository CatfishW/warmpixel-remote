#!/bin/bash
# Builds "Warmpixel Remote.app" (arm64), embeds the web UI, signs it with the
# Developer ID identity. Output: dist/macos/Warmpixel Remote.app (+ .zip)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="${VERSION:-$(cat "$ROOT/VERSION")}"
IDENTITY="${IDENTITY:--}"
OUT="$ROOT/dist/macos"
APP="$OUT/Warmpixel Remote.app"
export MACOSX_DEPLOYMENT_TARGET=13.0

scripts/prepare-web.sh
scripts/build-runtime.sh
scripts/build-opus-macos.sh
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
go build -trimpath -ldflags "-s -w -X github.com/CatfishW/warmpixel-remote/internal/host.Version=${VERSION} -X main.defaultServer=${WPR_SERVER:-https://remote.warmpix.com}" -o "$APP/Contents/MacOS/Warmpixel Remote" ./cmd/wpr-agent
rm -f "$APP/Contents/Resources/AppIcon.icns"
cp branding/remote.icns "$APP/Contents/Resources/WarmpixelHeart.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Warmpixel Remote</string>
  <key>CFBundleDisplayName</key><string>Warmpixel Remote</string>
  <key>CFBundleIdentifier</key><string>com.warmpixel.remote</string>
  <key>CFBundleExecutable</key><string>Warmpixel Remote</string>
  <key>CFBundleIconFile</key><string>WarmpixelHeart.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSLocalNetworkUsageDescription</key><string>Warmpixel Remote 需要在局域网内直连同 Wi-Fi 下的电脑与手机，实现超低延迟 P2P 远控。</string>
  <key>NSBonjourServices</key><array><string>_mdns._udp</string></array>
  <key>NSMicrophoneUsageDescription</key><string>Warmpixel Remote 需要麦克风以支持远程语音。</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>com.warmpixel.remote</string><key>CFBundleURLSchemes</key><array><string>warmpixel</string></array></dict></array>
</dict></plist>
PLIST

if [[ $IDENTITY == - ]]; then codesign --force --sign - "$APP"
else codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP"; fi
codesign --verify --strict --verbose=1 "$APP"
(cd "$OUT" && rm -f "Warmpixel-Remote-$VERSION-macos-arm64.zip" && ditto -c -k --keepParent "Warmpixel Remote.app" "Warmpixel-Remote-$VERSION-macos-arm64.zip")
ls -la "$OUT"

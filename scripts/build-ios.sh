#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
scripts/prepare-web.sh
rm -rf apps/ios/web
cp -R web/dist apps/ios/web
v=$(cat VERSION)
IFS=. read -r major minor patch <<< "$v"
args=("MARKETING_VERSION=$v" "CURRENT_PROJECT_VERSION=$((major*10000+minor*100+patch))")
if [[ ${SIGN:-0} == 1 || ${IOS_DEVICE:-0} == 1 ]]; then
  platform=iphoneos
  target=aarch64-apple-ios
else
  platform=iphonesimulator
  case "$(uname -m)" in arm64) target=aarch64-apple-ios-sim;; *) target=x86_64-apple-ios;; esac
fi
cargo build --locked --release --target "$target" -p warmpixel-runtime
mkdir -p "apps/ios/lib/$platform"
cp "target/$target/release/libwarmpixel_runtime.a" "apps/ios/lib/$platform/"
cd apps/ios
xcodegen generate --quiet
if [[ $platform == iphoneos ]]; then
  if [[ ${SIGN:-0} == 1 ]]; then
    args+=("DEVELOPMENT_TEAM=${DEVELOPMENT_TEAM:?Set Apple team for device signing}" -allowProvisioningUpdates)
  else
    args+=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO)
  fi
  xcodebuild -project WarmpixelRemote.xcodeproj -scheme WarmpixelRemote -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$root/dist/ios/WarmpixelRemote.xcarchive" "${args[@]}" archive
  if [[ ${SIGN:-0} != 1 ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    mkdir "$stage/Payload"
    ditto "$root/dist/ios/WarmpixelRemote.xcarchive/Products/Applications/Warmpixel Remote.app" "$stage/Payload/Warmpixel Remote.app"
    (cd "$stage" && COPYFILE_DISABLE=1 zip -qr app.ipa Payload)
    mv "$stage/app.ipa" "$root/dist/ios/WarmpixelRemote-$v-ios-unsigned.ipa"
  fi
else
  xcodebuild -project WarmpixelRemote.xcodeproj -scheme WarmpixelRemote -configuration Debug \
    -destination 'generic/platform=iOS Simulator' -sdk iphonesimulator -derivedDataPath "$root/dist/ios/derived" \
    "${args[@]}" "ARCHS=$(uname -m)" ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build
fi

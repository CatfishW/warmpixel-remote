#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(cat VERSION)
out="dist/releases/$v"
mkdir -p dist/releases
stage=$(mktemp -d "dist/releases/.stage-$v-XXXXXX")
trap 'rm -rf "$stage"' EXIT
files="$stage/files"
mkdir -p "$files/$v"
cp "dist/macos/Warmpixel-Remote-$v-macos-arm64.zip" "$files/Warmpixel-Remote-macos-arm64.zip"
if [[ -f "dist/macos/Warmpixel-Remote-$v-macos-arm64-notarized.zip" ]]; then
  cp "dist/macos/Warmpixel-Remote-$v-macos-arm64-notarized.zip" "$files/Warmpixel-Remote-macos-arm64-notarized.zip"
  ln -f "$files/Warmpixel-Remote-macos-arm64-notarized.zip" "$files/Warmpixel-Remote-macos-arm64.zip"
fi
for arch in amd64 arm64; do
  cp "dist/relay-$v/wpr-server-linux-$arch" "$files/wpr-server-linux-$arch"
  cp "dist/windows/WarmpixelRemote-$v-$arch.exe" "$files/WarmpixelRemote-$arch.exe"
done
for suffix in '' -ubuntu22.04; do
  cp "dist/linux/warmpixel-remote-$v-linux-amd64$suffix.tar.gz" "$files/warmpixel-remote-linux-amd64$suffix.tar.gz"
done
cp "dist/android/WarmpixelRemote-$v-release.apk" "$files/WarmpixelRemote.apk"
COPYFILE_DISABLE=1 tar -czf "$files/web-bundle.tar.gz" -C web/dist .
for pkg in "$files"/*; do [[ ! -f $pkg ]] || ln "$pkg" "$files/$v/"; done
(cd "$files/$v" && shasum -a 256 * > ../SHA256SUMS)
IFS=. read -r major minor patch <<< "$v"
go run ./tools/release manifest -version "$v" -notes "${NOTES:-}" -dir "$stage" -android-code "$((major*10000+minor*100+patch))"
if [[ -e "$out" ]]; then echo "Release directory already exists: $out" >&2; exit 1; fi
mv "$stage" "$out"
echo "$out"

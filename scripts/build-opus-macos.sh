#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
prefix="$root/target/opus-macos-$(uname -m)"
if [[ -f "$prefix/lib/libopus.a" ]]; then exit 0; fi
src="$root/third_party/src/opus-1.5.2"
if [[ ! -x "$src/configure" ]]; then
  mkdir -p third_party/src
  archive="$root/target/opus-1.5.2.tar.gz"
  curl -fLsS https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz -o "$archive"
  echo "65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1  $archive" | shasum -a 256 -c -
  tar -C third_party/src -xzf "$archive"
fi
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cd "$build"
export MACOSX_DEPLOYMENT_TARGET=13.0
CFLAGS="-O3 -mmacosx-version-min=13.0" "$src/configure" --prefix="$prefix" --enable-static --disable-shared --disable-extra-programs --disable-doc
make -j"$(sysctl -n hw.ncpu)" >/dev/null
make install >/dev/null

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ndk="${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to an installed Android NDK}"
bins=("$ndk"/toolchains/llvm/prebuilt/*/bin)
v=$(cat VERSION)

# Build the Go host engine (PAKE + WebRTC + BWE + smart multi-relay + account link)
# as a c-shared JNI library for all 4 Android ABIs.
for spec in \
  "arm64:arm64-v8a:aarch64-linux-android:aarch64-linux-android24-clang:" \
  "arm:armeabi-v7a:armv7-linux-androideabi:armv7a-linux-androideabi24-clang:7" \
  "amd64:x86_64:x86_64-linux-android:x86_64-linux-android24-clang:" \
  "386:x86:i686-linux-android:i686-linux-android24-clang:"
do
  IFS=: read -r goarch abi triple cc goarm <<< "$spec"
  rt_in="target/$triple/release/libwarmpixel_runtime.a"
  rt_dir="target/native/android-$goarch"
  mkdir -p "$rt_dir"
  # Strip Rust LTO bitcode sections so Go's cgo linker links pure native objects.
  "${bins[0]}/llvm-objcopy" --remove-section=.llvmbc --remove-section=.llvmcmd \
    "$rt_in" "$rt_dir/libwarmpixel_runtime.a"

  out="apps/android/app/src/main/jniLibs/$abi"
  mkdir -p "$out"
  echo "==> building libwprhost.so ($abi / GOOS=android GOARCH=$goarch)"
  env CGO_ENABLED=1 GOOS=android GOARCH="$goarch" ${goarm:+GOARM="$goarm"} \
    CC="${bins[0]}/$cc" \
    go build -buildmode=c-shared -trimpath \
    -ldflags="-checklinkname=0 -s -w -X github.com/CatfishW/warmpixel-remote/internal/host.Version=$v -extldflags='-Wl,-z,max-page-size=16384'" \
    -o "$out/libwprhost.so" ./cmd/wpr-android-host
  rm -f "$out/libwprhost.h"
  "${bins[0]}/llvm-strip" --strip-unneeded "$out/libwprhost.so"
done

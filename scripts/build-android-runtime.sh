#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ndk="${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to an installed Android NDK}"
bins=("$ndk"/toolchains/llvm/prebuilt/*/bin)
for target in aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android; do
  case "$target" in
    aarch64*) abi=arm64-v8a; cc=aarch64-linux-android24-clang;;
    armv7*) abi=armeabi-v7a; cc=armv7a-linux-androideabi24-clang;;
    i686*) abi=x86; cc=i686-linux-android24-clang;;
    x86_64*) abi=x86_64; cc=x86_64-linux-android24-clang;;
  esac
  cargo build --locked --release -p warmpixel-runtime --target "$target" --features freestanding
  out="apps/android/app/src/main/jniLibs/$abi"
  mkdir -p "$out"
  "${bins[0]}/$cc" -shared -Oz -fvisibility=hidden -Wl,--gc-sections,-z,max-page-size=16384,--exclude-libs,ALL \
    apps/android/app/src/main/cpp/update.c "target/$target/release/libwarmpixel_runtime.a" -o "$out/libwpr.so"
  "${bins[0]}/llvm-strip" --strip-unneeded "$out/libwpr.so"
done

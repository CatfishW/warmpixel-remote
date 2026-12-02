#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
platform="${1:-$(go env GOOS)-$(go env GOARCH)}"
case "$platform" in
 darwin-arm64) triple=aarch64-apple-darwin;;
 darwin-amd64) triple=x86_64-apple-darwin;;
 linux-amd64) triple=x86_64-unknown-linux-gnu;;
 linux-arm64) triple=aarch64-unknown-linux-gnu;;
 windows-amd64) triple=x86_64-pc-windows-gnullvm;;
 windows-arm64) triple=aarch64-pc-windows-gnullvm;;
 *) echo "Unsupported desktop target $platform" >&2; exit 1;;
esac
cargo build --locked --release -p warmpixel-runtime --target "$triple" --features freestanding
mkdir -p "target/native/$platform"
# The prebuilt Rust core contains both native code and compiler bitcode.
# cgo links native objects. Keep the machine code and symbol index only.
host=$(rustc -vV | awk '/^host:/ {print $2}')
objcopy="${LLVM_OBJCOPY:-$(command -v llvm-objcopy || true)}"
if [[ -z "$objcopy" ]]; then objcopy="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-objcopy"; fi
if [[ $platform == darwin-* ]]; then sections=(__LLVM,__bitcode __LLVM,__cmdline); else sections=(.llvmbc .llvmcmd); fi
"$objcopy" --remove-section="${sections[0]}" --remove-section="${sections[1]}" \
  "target/$triple/release/libwarmpixel_runtime.a" "target/native/$platform/libwarmpixel_runtime.a"

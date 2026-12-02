#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --release --target wasm32-unknown-unknown -p warmpixel-client
wasm-bindgen --target web --out-name client --out-dir web/src/generated \
  target/wasm32-unknown-unknown/release/warmpixel_client.wasm

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(cat VERSION)
mkdir -p "dist/relay-$v"
for arch in amd64 arm64; do
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -ldflags "-s -w -X main.version=$v" \
    -o "dist/relay-$v/wpr-server-linux-$arch" ./cmd/wpr-server
done

#!/bin/bash
# Runs inside ubuntu:24.04 with the source at /w/src; writes /w/out/*.tar.gz
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if ! pkg-config --exists libavcodec x11 xext xtst xfixes xdamage xrandr libavutil libswscale opus; then
apt-get update -qq >/dev/null
apt-get install -y -qq build-essential pkg-config curl ca-certificates libx11-dev libxext-dev libxtst-dev libxfixes-dev \
  libxdamage-dev libxrandr-dev libavcodec-dev libavutil-dev libswscale-dev libopus-dev >/dev/null
fi
if [[ ! -x /usr/local/go/bin/go ]]; then
curl -fsSL "https://go.dev/dl/go${GOV}.linux-amd64.tar.gz" | tar -C /usr/local -xzf -
fi
export PATH=/usr/local/go/bin:$PATH GOFLAGS=-buildvcs=false
cd /w/src
mkdir -p /w/out/warmpixel-remote
CGO_ENABLED=1 go build -trimpath -ldflags "-s -w -X github.com/CatfishW/warmpixel-remote/internal/host.Version=${VERSION} -X main.buildFlavor=${FLAVOR:-}" -o /w/out/warmpixel-remote/warmpixel-remote ./cmd/wpr-agent
cp packaging/linux/icon.png packaging/linux/install.sh /w/out/warmpixel-remote/
chmod +x /w/out/warmpixel-remote/install.sh
tar -C /w/out -czf /w/out/warmpixel-remote-linux-amd64.tar.gz warmpixel-remote

#!/bin/sh
# Build the Linux host binaries (wpr-agent, wpr-probe) into bin/linux-<arch>/.
#
#   scripts/linux-build.sh          build
#   scripts/linux-build.sh --deps   print the package install command for this distro
#
# Needs Go >= the version in go.mod, a C compiler, pkg-config and the -dev packages
# listed in docs/LINUX-HOST.md. Nothing is installed by this script.
set -eu
cd "$(dirname "$0")/.."

PKGS_DEB="build-essential pkg-config libx11-dev libxext-dev libxtst-dev libxfixes-dev libxdamage-dev libxrandr-dev libavcodec-dev libavutil-dev libswscale-dev libopus-dev"
PKGS_RPM="gcc pkgconf-pkg-config libX11-devel libXext-devel libXtst-devel libXfixes-devel libXdamage-devel libXrandr-devel ffmpeg-free-devel opus-devel"
PKGS_ARCH="base-devel pkgconf libx11 libxext libxtst libxfixes libxdamage libxrandr ffmpeg opus"

if [ "${1:-}" = "--deps" ]; then
	if command -v apt-get >/dev/null 2>&1; then echo "sudo apt-get install -y $PKGS_DEB"
	elif command -v dnf >/dev/null 2>&1; then echo "sudo dnf install -y $PKGS_RPM   # RPM Fusion 'ffmpeg-devel' adds x264/NVENC"
	elif command -v pacman >/dev/null 2>&1; then echo "sudo pacman -S --needed $PKGS_ARCH"
	else echo "install: X11 (x11 xext xtst xfixes xdamage xrandr), FFmpeg (libavcodec libavutil libswscale) and opus development packages"
	fi
	exit 0
fi

missing=""
for m in x11 xext xtst xfixes xdamage xrandr libavcodec libavutil libswscale opus; do
	pkg-config --exists "$m" 2>/dev/null || missing="$missing $m"
done
if [ -n "$missing" ]; then
	echo "missing pkg-config modules:$missing" >&2
	echo "run: $(sh "$0" --deps)" >&2
	exit 1
fi

arch=$(go env GOARCH)
out="bin/linux-$arch"
mkdir -p "$out"
echo "libavcodec $(pkg-config --modversion libavcodec), $(go version | cut -d' ' -f3) $arch"
CGO_ENABLED=1 go build -trimpath -ldflags "-s -w" -o "$out/wpr-agent" ./cmd/wpr-agent
CGO_ENABLED=1 go build -trimpath -ldflags "-s -w" -o "$out/wpr-probe" ./cmd/wpr-probe
echo "built $out/wpr-agent $out/wpr-probe"

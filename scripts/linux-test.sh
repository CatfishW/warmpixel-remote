#!/bin/bash
# Headless self-test of the Linux native layer (capture/encode, cursor, input, audio).
#
#   scripts/linux-test.sh            run on this Linux machine (needs the build deps + Xvfb;
#                                    ffmpeg, xterm, mesa-utils, pulseaudio make it more thorough)
#   scripts/linux-test.sh --docker   run inside a throwaway ubuntu:24.04 container on the
#                                    current docker host (works with DOCKER_HOST=ssh://box);
#                                    the container is removed afterwards
#
# Env: GO_VERSION (default: the go directive of go.mod), SECS (capture seconds, default 3).
set -u
cd "$(dirname "$0")/.."
ROOT=$(pwd)

if [ "${1:-}" = "--docker" ]; then
	set -e
	GOV=${GO_VERSION:-$(awk '/^go /{print $2}' go.mod)}
	name="wpr-linux-test-$$"
	trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
	docker run -d --name "$name" --shm-size=1g ubuntu:24.04 sleep infinity >/dev/null
	docker exec "$name" mkdir -p /src
	mac=""
	tar --version 2>/dev/null | grep -q bsdtar && mac="--no-mac-metadata"
	COPYFILE_DISABLE=1 tar $mac -cf - go.mod go.sum cmd internal scripts packaging 2>/dev/null |
		docker exec -i "$name" tar xf - -C /src 2>/dev/null
	docker exec -e DEBIAN_FRONTEND=noninteractive -e GOV="$GOV" -e SECS="${SECS:-3}" "$name" bash -c '
		set -e
		apt-get update -qq
		apt-get install -y -qq --no-install-recommends build-essential pkg-config libx11-dev libxext-dev libxtst-dev \
			libxfixes-dev libxdamage-dev libxrandr-dev libavcodec-dev libavutil-dev libswscale-dev libopus-dev \
			xvfb x11-utils xterm xdotool mesa-utils ffmpeg xclip pulseaudio pulseaudio-utils curl ca-certificates >/dev/null
		arch=$(dpkg --print-architecture)
		curl -fsSL "https://go.dev/dl/go${GOV}.linux-${arch}.tar.gz" | tar xz -C /usr/local
		export PATH=/usr/local/go/bin:$PATH
		cd /src && GOOS=linux go vet ./internal/native/ && bash scripts/linux-test.sh'
	exit $?
fi

[ "$(uname -s)" = Linux ] || { echo "run on Linux, or use --docker" >&2; exit 2; }
command -v Xvfb >/dev/null || { echo "Xvfb not found (apt install xvfb)" >&2; exit 2; }
SECS=${SECS:-3}
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; rm -rf "$work"; }
trap cleanup EXIT

echo "== build"
CGO_ENABLED=1 go build -o "$work/wpr-probe" ./cmd/wpr-probe || exit 1
probe="$work/wpr-probe"

d=99
while [ -e "/tmp/.X11-unix/X$d" ] || [ -e "/tmp/.X$d-lock" ]; do d=$((d + 1)); done
Xvfb ":$d" -screen 0 1920x1080x24 -nolisten tcp >"$work/xvfb.log" 2>&1 &
pids+=($!)
export DISPLAY=":$d"
for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done 2>/dev/null
sleep 0.5

fail=0
step() { echo; echo "== $*"; }

step "displays / codecs"
WPR_DEBUG=1 "$probe" 2>&1 | grep -vE 'nvenc|qsv|libcuda|MFX|unavailable$' || fail=1

if command -v glxgears >/dev/null; then
	glxgears -geometry 640x480+100+100 >/dev/null 2>&1 &
	pids+=($!)
fi
if command -v xterm >/dev/null; then
	xterm -geometry 80x12+1000+700 -e sh -c 'while :; do date +%s.%N; sleep 0.02; done' >/dev/null 2>&1 &
	pids+=($!)
fi
sleep 1

step "capture ${SECS}s H.264 1080p60"
WPR_DEBUG=1 "$probe" -capture "$SECS" -o "$work/t.h264" 2>&1 | grep -E 'wpr: (encoder|capture|convert|video)|^video|encode ms|capture->' || fail=1
if command -v ffmpeg >/dev/null; then
	if ffmpeg -v error -i "$work/t.h264" -f null - && command -v ffprobe >/dev/null; then
		echo "decode ok: $(ffprobe -v error -show_entries stream=codec_name,profile,width,height -of compact=p=0 "$work/t.h264")"
	else
		echo "DECODE FAILED"; fail=1
	fi
fi

step "capture 720p (scaled)"
"$probe" -capture 2 -w 1280 -h 720 2>&1 | grep -E '^video|capture->' || fail=1

step "cursor shapes"
(sleep 0.4; command -v xdotool >/dev/null && xdotool mousemove 1050 750 && sleep 0.3 && xdotool mousemove 10 10) &
"$probe" -cursor 1.5 2>&1 | grep -E 'cursor' || fail=1

step "input"
if command -v xterm >/dev/null; then
	LANG=C.UTF-8 LC_ALL=C.UTF-8 xterm -u8 -geometry 100x20+700+400 -e sh -c "stty -echo; cat > $work/typed.txt" >/dev/null 2>&1 &
	pids+=($!)
	sleep 1
fi
LANG=C.UTF-8 "$probe" -input-test || fail=1
sleep 0.5
if [ -f "$work/typed.txt" ]; then
	want=$'hiA\nHello, World! äöü €→世界 😀'
	got=$(cat "$work/typed.txt")
	if [ "$got" = "$want" ]; then echo "typed text ok"; else echo "typed text MISMATCH: $(printf %q "$got")"; fail=1; fi
fi

step "audio"
if command -v pulseaudio >/dev/null && ! pactl info >/dev/null 2>&1; then
	pulseaudio -D --exit-idle-time=-1 >/dev/null 2>&1 && sleep 1
fi
if pactl info >/dev/null 2>&1 && command -v ffmpeg >/dev/null && command -v pacat >/dev/null; then
	(ffmpeg -v error -f lavfi -i sine=f=440:d=4 -f s16le -ar 48000 -ac 2 - | pacat --format=s16le --rate=48000 --channels=2) &
	sleep 1
	"$probe" -audio 2 2>&1 | grep -E 'audio' || fail=1
else
	"$probe" -audio 1 2>&1 | grep -E 'audio'
fi

echo
[ $fail = 0 ] && echo "ALL OK" || echo "SOME CHECKS FAILED"
exit $fail

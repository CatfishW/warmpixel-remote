#!/usr/bin/env bash
# Docker may be local or selected using DOCKER_HOST. Build a matching Ubuntu
# executable with a precompiled Rust archive and the already bundled Web UI.
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(cat VERSION)
distro=${DISTRO:-24.04}
case "$distro" in 24.04) suffix=; flavor=;; 22.04) suffix=-ubuntu22.04; flavor=ubuntu22.04;; *) exit 2;; esac
scripts/prepare-web.sh
scripts/build-runtime.sh linux-amd64
run_docker() {
  local cmd=(docker)
  if [[ -n ${DOCKER_SUDO:-} ]]; then cmd=(sudo -n docker); fi
  if [[ -n ${BUILD_HOST:-} ]]; then ssh "$BUILD_HOST" "${cmd[@]}" "$@"; else "${cmd[@]}" "$@"; fi
}
name="wpr-build-$(date +%s)-$$"
run_docker create --platform linux/amd64 --name "$name" -e VERSION="$v" -e FLAVOR="$flavor" -e GOV="$(awk '/^go /{print $2}' go.mod)" \
  "${BUILD_IMAGE:-ubuntu:$distro}" sleep infinity >/dev/null
trap 'run_docker rm -f "$name" >/dev/null' EXIT
# Copy only build inputs, including the embedded files. Device state and
# signing material have no role on the Linux builder.
run_docker start "$name" >/dev/null
run_docker exec "$name" mkdir -p /w/src /w/out
COPYFILE_DISABLE=1 tar -cf - go.mod go.sum cmd internal packaging/linux target/native/linux-amd64 | run_docker exec -i "$name" tar -xf - -C /w/src
run_docker exec "$name" bash /w/src/packaging/linux/build-in-container.sh
mkdir -p dist/linux
artifact="dist/linux/warmpixel-remote-$v-linux-amd64${suffix}.tar.gz"
run_docker exec "$name" cat /w/out/warmpixel-remote-linux-amd64.tar.gz > "$artifact.part"
mv "$artifact.part" "$artifact"

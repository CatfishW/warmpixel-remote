#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${WPR_WEB_PREPARED:-0} == 1 ]]; then
  test -s web/dist/index.html && test -s internal/webui/dist/index.html && compgen -G "web/dist/assets/*.wasm" >/dev/null
  exit $?
fi
scripts/build-client.sh
(cd web && npm run bundle)
mkdir -p internal/webui
rm -rf internal/webui/dist
cp -R web/dist internal/webui/dist

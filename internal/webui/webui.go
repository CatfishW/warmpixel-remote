// Package webui embeds the built web client (copied here by scripts/build-web.sh).
package webui

import "embed"

//go:embed all:dist
var Dist embed.FS

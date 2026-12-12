//go:build linux && !android

package native

// Linux (X11) build of the native layer: native_linux.c, video_linux.c, input_linux.c,
// audio_linux.c, clip_linux.c. Build deps (Debian/Ubuntu):
//
//	build-essential pkg-config libx11-dev libxext-dev libxtst-dev libxfixes-dev
//	libxdamage-dev libxrandr-dev libavcodec-dev libavutil-dev libswscale-dev
//
// libpulse-simple is dlopen'ed at run time (no build dependency). See docs/LINUX-HOST.md.

/*
#cgo linux pkg-config: x11 xext xtst xfixes xdamage xrandr libavcodec libavutil libswscale
#cgo linux LDFLAGS: -ldl -lpthread
*/
import "C"

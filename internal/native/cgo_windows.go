//go:build windows

package native

// The Windows implementation lives in native_windows.c (displays, audio, cursor,
// input, privacy, block-input, power, clipboard) and video_windows.c (Desktop
// Duplication + D3D11 video processor + Media Foundation encoder).
// Version-specific APIs (DPI awareness, d3dcompiler, avrt, winmm, powrprof, sas)
// are resolved at runtime, so the binary still loads on older Windows builds.

/*
#include <stdint.h>
int wpr_video_color_mode(int64_t);
#cgo windows CFLAGS: -O2 -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers -DCOBJMACROS -DCINTERFACE -DUNICODE -D_UNICODE
#cgo windows LDFLAGS: -ld3d11 -ldxgi -lmfplat -lole32 -loleaut32 -luser32 -lgdi32 -ladvapi32
*/
import "C"

func (v *Video) ColorMode() string {
	switch C.wpr_video_color_mode(v.h) {
	case 1:
		return "hdr-sdr"
	case 2:
		return "system-sdr"
	}
	return "sdr"
}

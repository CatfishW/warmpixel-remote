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
uint32_t wpr_input_failures(void);
int wpr_match_display_mode(uint32_t display_id, int target_w, int target_h);
void wpr_restore_display_modes(void);
#cgo windows CFLAGS: -O2 -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers -DCOBJMACROS -DCINTERFACE -DUNICODE -D_UNICODE
#cgo windows LDFLAGS: -ld3d11 -ldxgi -lmfplat -lole32 -loleaut32 -luser32 -lgdi32 -ladvapi32 -lshell32
*/
import "C"

func InputFailures() uint32 { return uint32(C.wpr_input_failures()) }

func MatchDisplayMode(displayID uint32, targetW, targetH int) bool {
	return C.wpr_match_display_mode(C.uint32_t(displayID), C.int(targetW), C.int(targetH)) == 1
}

func RestoreDisplayModes() { C.wpr_restore_display_modes() }

func (v *Video) ColorMode() string {
	switch C.wpr_video_color_mode(v.h) {
	case 1:
		return "hdr-sdr"
	case 2:
		return "system-sdr"
	}
	return "sdr"
}

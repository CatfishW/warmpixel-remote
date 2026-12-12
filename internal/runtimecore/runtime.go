// Package runtimecore bridges the native Rust runtime shared by installed clients.
package runtimecore

/*
#cgo darwin,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/darwin-arm64 -lwarmpixel_runtime
#cgo darwin,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/darwin-amd64 -lwarmpixel_runtime
#cgo linux,!android,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/linux-amd64 -lwarmpixel_runtime
#cgo linux,!android,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/linux-arm64 -lwarmpixel_runtime
#cgo windows,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/windows-amd64 -lwarmpixel_runtime
#cgo windows,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/windows-arm64 -lwarmpixel_runtime
#cgo android,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/android-arm64 -lwarmpixel_runtime
#cgo android,arm LDFLAGS: -L${SRCDIR}/../../target/native/android-arm -lwarmpixel_runtime
#cgo android,386 LDFLAGS: -L${SRCDIR}/../../target/native/android-386 -lwarmpixel_runtime
#cgo android,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/android-amd64 -lwarmpixel_runtime
#include <stdint.h>
#include <stddef.h>
typedef struct { uint32_t limit, pressure, spare; } wpr_motion;
wpr_motion wpr_motion_step(wpr_motion, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
uint64_t wpr_video_size(uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
uint32_t wpr_history_packets(uint32_t);
int32_t wpr_verify_ed25519(const uint8_t*, const uint8_t*, size_t, const uint8_t*);
*/
import "C"
import "unsafe"

func VideoSize(w, h, vw, vh, fps int) (int, int) {
	v := uint64(C.wpr_video_size(C.uint32_t(max(w, 2)), C.uint32_t(max(h, 2)), C.uint32_t(max(vw, 0)), C.uint32_t(max(vh, 0)), C.uint32_t(max(fps, 1))))
	return int(v >> 32), int(uint32(v))
}
func HistoryPackets(kbps int) uint16 { return uint16(C.wpr_history_packets(C.uint32_t(kbps))) }
func Verify(key, body, sig []byte) bool {
	if len(key) != 32 || len(sig) != 64 || len(body) == 0 {
		return false
	}
	ptr := func(b []byte) *C.uint8_t { return (*C.uint8_t)(unsafe.Pointer(&b[0])) }
	return C.wpr_verify_ed25519(ptr(key), ptr(body), C.size_t(len(body)), ptr(sig)) == 1
}

// Motion is per-stream. The caller serializes Step with changes to the requested video mode.
type Motion struct{ state C.wpr_motion }

func (m Motion) FPS(requested int) int {
	if m.state.limit == 0 {
		return requested
	}
	return min(requested, int(m.state.limit))
}

func (m *Motion) Step(requested, pixels, budget, sent, fps int, efficient, congested bool) int {
	var e, c C.uint32_t
	if efficient {
		e = 1
	}
	if congested {
		c = 1
	}
	m.state = C.wpr_motion_step(m.state, C.uint32_t(requested), C.uint32_t(pixels), C.uint32_t(budget), C.uint32_t(sent), C.uint32_t(fps), e, c)
	return m.FPS(requested)
}

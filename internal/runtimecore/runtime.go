// Package runtimecore bridges the native Rust runtime shared by installed clients.
package runtimecore

/*
#cgo darwin,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/darwin-arm64 -lwarmpixel_runtime
#cgo darwin,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/darwin-amd64 -lwarmpixel_runtime
#cgo linux,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/linux-amd64 -lwarmpixel_runtime
#cgo linux,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/linux-arm64 -lwarmpixel_runtime
#cgo windows,amd64 LDFLAGS: -L${SRCDIR}/../../target/native/windows-amd64 -lwarmpixel_runtime
#cgo windows,arm64 LDFLAGS: -L${SRCDIR}/../../target/native/windows-arm64 -lwarmpixel_runtime
#include <stdint.h>
#include <stddef.h>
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

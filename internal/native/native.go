//go:build darwin || windows || linux

// Package native wraps the per-platform capture/encode/input layer (native.h).
package native

/*
#include <stdlib.h>
#include "native.h"
*/
import "C"

import (
	"errors"
	"runtime/cgo"
	"sync"
	"unsafe"
)

type Display struct {
	ID      uint32 `json:"id"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	W       int    `json:"w"`
	H       int    `json:"h"`
	PW      int    `json:"pw"`
	PH      int    `json:"ph"`
	Primary bool   `json:"primary"`
	Refresh int    `json:"hz"`
	Name    string `json:"name"`
}

const (
	CodecH264 = 0
	CodecHEVC = 1
	CodecAV1  = 2
)

const (
	PermScreen = 0
	PermInput  = 1
)

func Init() error {
	if C.wpr_init() != 0 {
		return errors.New("native init failed")
	}
	return nil
}

func NowUs() int64 { return int64(C.wpr_now_us()) }

func Displays() []Display {
	var buf [16]C.wpr_display
	n := int(C.wpr_list_displays(&buf[0], 16))
	out := make([]Display, 0, n)
	for i := 0; i < n; i++ {
		d := buf[i]
		out = append(out, Display{
			ID: uint32(d.id), X: int(d.x), Y: int(d.y), W: int(d.w), H: int(d.h),
			PW: int(d.pw), PH: int(d.ph), Primary: d.primary != 0, Refresh: int(d.refresh_hz),
			Name: C.GoString(&d.name[0]),
		})
	}
	return out
}

func Perm(which int) bool       { return C.wpr_perm(C.int(which)) == 1 }
func PermRequest(which int)     { C.wpr_perm_request(C.int(which)) }
func CodecSupported(c int) bool { return C.wpr_codec_supported(C.int(c)) == 1 }

// ---- video ----

type VideoConfig struct {
	CanEncode   func() bool
	DisplayID   uint32
	Width       int
	Height      int
	FPS         int
	BitrateKbps int
	Codec       int
	ShowCursor  bool
	GOP         int
}

// VideoSink receives Annex-B access units. data is only valid during the call.
type VideoSink func(data []byte, key bool, captureUs int64, encUs int32)

type Video struct {
	admit  func() bool
	h      C.int64_t
	handle cgo.Handle
	sink   VideoSink
	// OnStop is called (from a native thread) when the OS ends the capture stream.
	onStop        func(reason string)
	stoppedReason string
	mu            sync.Mutex
	done          bool
}

func StartVideo(cfg VideoConfig, sink VideoSink) (*Video, error) {
	v := &Video{sink: sink, admit: cfg.CanEncode}
	v.handle = cgo.NewHandle(v)
	c := C.wpr_video_cfg{
		display_id: C.uint32_t(cfg.DisplayID), width: C.int32_t(cfg.Width), height: C.int32_t(cfg.Height),
		fps: C.int32_t(cfg.FPS), bitrate_kbps: C.int32_t(cfg.BitrateKbps), codec: C.int32_t(cfg.Codec),
		gop: C.int32_t(cfg.GOP),
	}
	if cfg.ShowCursor {
		c.show_cursor = 1
	}
	var errBuf [256]C.char
	h := C.wpr_video_start(&c, C.uintptr_t(v.handle), &errBuf[0], 256)
	if h == 0 {
		v.handle.Delete()
		return nil, errors.New(C.GoString(&errBuf[0]))
	}
	v.h = h
	return v, nil
}

func (v *Video) ChangeSeq() uint64 {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.done {
		return 0
	}
	return uint64(C.wpr_video_change_seq(v.h))
}
func (v *Video) Refine() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if !v.done {
		C.wpr_video_refresh(v.h)
	}
}
func (v *Video) Keyframe() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if !v.done {
		C.wpr_video_keyframe(v.h)
	}
}
func (v *Video) SetBitrate(kbps int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if !v.done {
		C.wpr_video_bitrate(v.h, C.int32_t(kbps))
	}
}
func (v *Video) SetFPS(fps int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if !v.done {
		C.wpr_video_fps(v.h, C.int32_t(fps))
	}
}

// The OS can stop capture during startup, before the session has installed it.
func (v *Video) SetStopHandler(f func(string)) {
	v.mu.Lock()
	v.onStop = f
	reason, done := v.stoppedReason, v.done
	v.mu.Unlock()
	if !done && reason != "" {
		go f(reason)
	}
}

func (v *Video) Stop() {
	v.mu.Lock()
	if v.done {
		v.mu.Unlock()
		return
	}
	v.done = true
	v.mu.Unlock()
	C.wpr_video_stop(v.h)
	v.handle.Delete()
}

//export wprOnVideoStopped
func wprOnVideoStopped(h C.uintptr_t, reason *C.char) {
	v, ok := cgo.Handle(h).Value().(*Video)
	if !ok {
		return
	}
	v.mu.Lock()
	if v.done || v.stoppedReason != "" {
		v.mu.Unlock()
		return
	}
	text := C.GoString(reason)
	if text == "" {
		text = "capture stopped"
	}
	v.stoppedReason = text
	f := v.onStop
	v.mu.Unlock()
	if f != nil {
		go f(text)
	}
}

//export wprVideoReady
func wprVideoReady(h C.uintptr_t) C.int {
	v := cgo.Handle(h).Value().(*Video)
	if v.admit == nil || v.admit() {
		return 1
	}
	return 0
}

//export wprOnVideo
func wprOnVideo(h C.uintptr_t, data *C.uint8_t, n C.int, key C.int, capUs C.int64_t, encUs C.int32_t) {
	v, ok := cgo.Handle(h).Value().(*Video)
	if !ok || v.sink == nil {
		return
	}
	b := unsafe.Slice((*byte)(unsafe.Pointer(data)), int(n))
	v.sink(b, key != 0, int64(capUs), int32(encUs))
}

// ---- audio ----

type AudioSink func(pcm []float32) // interleaved stereo 48 kHz, valid during the call

type Audio struct {
	h      C.int64_t
	handle cgo.Handle
	sink   AudioSink
	once   sync.Once
}

func StartAudio(sink AudioSink) (*Audio, error) {
	a := &Audio{sink: sink}
	a.handle = cgo.NewHandle(a)
	var errBuf [256]C.char
	h := C.wpr_audio_start(C.uintptr_t(a.handle), &errBuf[0], 256)
	if h == 0 {
		a.handle.Delete()
		return nil, errors.New(C.GoString(&errBuf[0]))
	}
	a.h = h
	return a, nil
}

func (a *Audio) Stop() {
	a.once.Do(func() {
		C.wpr_audio_stop(a.h)
		a.handle.Delete()
	})
}

//export wprOnAudio
func wprOnAudio(h C.uintptr_t, pcm *C.float, frames C.int) {
	a, ok := cgo.Handle(h).Value().(*Audio)
	if !ok || a.sink == nil {
		return
	}
	a.sink(unsafe.Slice((*float32)(unsafe.Pointer(pcm)), int(frames)*2))
}

// ---- cursor ----

type CursorSink func(rgba []byte, w, h, hotX, hotY int)

type Cursor struct {
	h      C.int64_t
	handle cgo.Handle
	sink   CursorSink
	once   sync.Once
}

func StartCursor(sink CursorSink) *Cursor {
	c := &Cursor{sink: sink}
	c.handle = cgo.NewHandle(c)
	c.h = C.wpr_cursor_start(C.uintptr_t(c.handle))
	return c
}

func (c *Cursor) Stop() {
	c.once.Do(func() {
		C.wpr_cursor_stop(c.h)
		c.handle.Delete()
	})
}

//export wprOnCursor
func wprOnCursor(h C.uintptr_t, rgba *C.uint8_t, w, hgt, hx, hy C.int) {
	c, ok := cgo.Handle(h).Value().(*Cursor)
	if !ok || c.sink == nil {
		return
	}
	n := int(w) * int(hgt) * 4
	c.sink(unsafe.Slice((*byte)(unsafe.Pointer(rgba)), n), int(w), int(hgt), int(hx), int(hy))
}

func CursorPos() (x, y int, visible bool) {
	var cx, cy, vis C.int32_t
	if C.wpr_cursor_pos(&cx, &cy, &vis) == 0 {
		return 0, 0, false
	}
	return int(cx), int(cy), vis != 0
}

// ---- input ----

func MouseAbs(display uint32, nx, ny float64) {
	C.wpr_mouse_abs(C.uint32_t(display), C.double(nx), C.double(ny))
}
func MouseRel(dx, dy int)          { C.wpr_mouse_rel(C.int32_t(dx), C.int32_t(dy)) }
func MouseButton(b int, down bool) { C.wpr_mouse_button(C.int(b), b2i(down)) }
func MouseWheel(dx, dy int)        { C.wpr_mouse_wheel(C.int32_t(dx), C.int32_t(dy)) }
func ReleaseAll()                  { C.wpr_release_all() }

// Key injects a USB HID usage (page 7); it is translated to the platform code.
func Key(hid uint16, down bool) {
	code, ok := hidToPlatform(hid)
	if !ok {
		return
	}
	C.wpr_key(C.uint32_t(code), b2i(down))
}

func Text(s string) {
	cs := C.CString(s)
	defer C.free(unsafe.Pointer(cs))
	C.wpr_text(cs)
}

func Privacy(on bool) bool    { return C.wpr_privacy(b2i(on)) == 1 }
func BlockInput(on bool) bool { return C.wpr_block_input(b2i(on)) == 1 }
func Power(action int) bool   { return C.wpr_power(C.int(action)) == 1 }

// ---- clipboard ----

func ClipSeq() int64 { return int64(C.wpr_clip_seq()) }

func ClipText() (string, bool) {
	p := C.wpr_clip_get_text()
	if p == nil {
		return "", false
	}
	defer C.wpr_free(unsafe.Pointer(p))
	return C.GoString(p), true
}

func SetClipText(s string) {
	cs := C.CString(s)
	defer C.free(unsafe.Pointer(cs))
	C.wpr_clip_set_text(cs)
}

func ClipPNG() []byte {
	var n C.int
	p := C.wpr_clip_get_png(&n)
	if p == nil {
		return nil
	}
	defer C.wpr_free(unsafe.Pointer(p))
	return C.GoBytes(unsafe.Pointer(p), n)
}

func SetClipPNG(b []byte) {
	if len(b) == 0 {
		return
	}
	C.wpr_clip_set_png((*C.uint8_t)(unsafe.Pointer(&b[0])), C.int(len(b)))
}

func b2i(b bool) C.int {
	if b {
		return 1
	}
	return 0
}

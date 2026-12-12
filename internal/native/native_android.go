//go:build android

// Package native provides the Android host capture/encode/input bridge.
// Callbacks are registered by cmd/wpr-android-host (JNI -> Kotlin HostBridge).
package native

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"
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

// AndroidBridge is implemented by cmd/wpr-android-host to call into Kotlin via JNI.
type AndroidBridge interface {
	Displays() []Display
	Perm(which int) bool
	PermRequest(which int)
	CodecSupported(codec int) bool
	StartVideo(handle int64, cfg VideoConfig) error
	StopVideo(handle int64)
	VideoKeyframe(handle int64)
	VideoBitrate(handle int64, kbps int)
	VideoFPS(handle int64, fps int)
	MouseAbs(nx, ny float64)
	MouseRel(dx, dy int)
	MouseButton(btn int, down bool)
	MouseWheel(dx, dy int)
	ReleaseAll()
	Key(hid uint16, down bool)
	Text(s string)
	MobileNav(action string)
	Power(action int) bool
	ClipSeq() int64
	ClipText() (string, bool)
	SetClipText(s string)
}

var (
	bridgeMu sync.RWMutex
	bridge   AndroidBridge

	videoMu      sync.RWMutex
	activeVideos = map[int64]*Video{}
	nextHandle   atomic.Int64
)

func SetAndroidBridge(b AndroidBridge) {
	bridgeMu.Lock()
	bridge = b
	bridgeMu.Unlock()
}

func getBridge() AndroidBridge {
	bridgeMu.RLock()
	b := bridge
	bridgeMu.RUnlock()
	return b
}

func Init() error { return nil }

func NowUs() int64 { return time.Now().UnixMicro() }

func Displays() []Display {
	if b := getBridge(); b != nil {
		if ds := b.Displays(); len(ds) > 0 {
			return ds
		}
	}
	return []Display{{ID: 0, W: 1080, H: 2400, PW: 1080, PH: 2400, Primary: true, Refresh: 60, Name: "手机屏幕"}}
}

func Perm(which int) bool {
	if b := getBridge(); b != nil {
		return b.Perm(which)
	}
	return false
}

func PermRequest(which int) {
	if b := getBridge(); b != nil {
		b.PermRequest(which)
	}
}

func CodecSupported(c int) bool {
	if b := getBridge(); b != nil {
		return b.CodecSupported(c)
	}
	return c == CodecH264
}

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

type VideoSink func(data []byte, key bool, captureUs int64, encUs int32)

type Video struct {
	admit         func() bool
	h             int64
	sink          VideoSink
	onStop        func(reason string)
	stoppedReason string
	changeSeq     atomic.Uint64
	mu            sync.Mutex
	done          bool
	needKey       bool
	lastKeyReq    time.Time
	lastRefineSeq uint64
	lastRefineAt  time.Time
	refinePending atomic.Bool
}

func StartVideo(cfg VideoConfig, sink VideoSink) (*Video, error) {
	b := getBridge()
	if b == nil {
		return nil, errors.New("android host bridge unavailable")
	}
	h := nextHandle.Add(1)
	v := &Video{h: h, sink: sink, admit: cfg.CanEncode}
	videoMu.Lock()
	activeVideos[h] = v
	videoMu.Unlock()
	if err := b.StartVideo(h, cfg); err != nil {
		videoMu.Lock()
		delete(activeVideos, h)
		videoMu.Unlock()
		return nil, err
	}
	return v, nil
}

func (v *Video) ChangeSeq() uint64 { return v.changeSeq.Load() }

func (v *Video) Refine() {
	v.mu.Lock()
	if v.done {
		v.mu.Unlock()
		return
	}
	h := v.h
	admit := v.admit
	seq := v.changeSeq.Load()
	now := time.Now()
	// Bound static refinement to at most one sync frame per settled screen update
	// and never spam IDRs while idle or under downstream backpressure.
	if seq == 0 || seq == v.lastRefineSeq || now.Sub(v.lastRefineAt) < 2*time.Second {
		v.mu.Unlock()
		return
	}
	v.mu.Unlock()

	if admit != nil && !admit() {
		return
	}

	v.mu.Lock()
	if v.done || v.changeSeq.Load() != seq || seq == v.lastRefineSeq || time.Since(v.lastRefineAt) < 2*time.Second {
		v.mu.Unlock()
		return
	}
	now = time.Now()
	v.lastRefineSeq = seq
	v.lastRefineAt = now
	v.lastKeyReq = now
	v.refinePending.Store(true)
	v.mu.Unlock()

	if b := getBridge(); b != nil {
		b.VideoKeyframe(h)
	}
}

func (v *Video) Keyframe() {
	v.mu.Lock()
	done := v.done
	h := v.h
	if !done {
		v.lastKeyReq = time.Now()
	}
	v.mu.Unlock()
	if !done {
		v.refinePending.Store(false)
		if b := getBridge(); b != nil {
			b.VideoKeyframe(h)
		}
	}
}

func (v *Video) SetBitrate(kbps int) {
	v.mu.Lock()
	done := v.done
	h := v.h
	v.mu.Unlock()
	if !done {
		if b := getBridge(); b != nil {
			b.VideoBitrate(h, kbps)
		}
	}
}

func (v *Video) SetFPS(fps int) {
	v.mu.Lock()
	done := v.done
	h := v.h
	v.mu.Unlock()
	if !done {
		if b := getBridge(); b != nil {
			b.VideoFPS(h, fps)
		}
	}
}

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
	h := v.h
	v.mu.Unlock()
	videoMu.Lock()
	delete(activeVideos, h)
	videoMu.Unlock()
	if b := getBridge(); b != nil {
		b.StopVideo(h)
	}
}

// PushAndroidVideoFrame delivers an Annex-B encoded frame from Kotlin MediaCodec into the active Go Session.
func PushAndroidVideoFrame(handle int64, data []byte, key bool, captureUs int64, encUs int32) {
	if len(data) == 0 {
		return
	}
	videoMu.RLock()
	v := activeVideos[handle]
	videoMu.RUnlock()
	if v == nil || v.sink == nil {
		return
	}
	v.mu.Lock()
	if v.done {
		v.mu.Unlock()
		return
	}
	admit := v.admit
	h := v.h
	v.mu.Unlock()

	// Honor downstream queue backpressure (matching wprVideoReady on desktop).
	// Because MediaCodec Surface encoding already produced this access unit,
	// dropping a frame breaks the P-frame reference chain: require a clean sync
	// frame once downstream capacity recovers rather than overflowing the queue.
	if admit != nil && !admit() {
		v.mu.Lock()
		if !v.done {
			v.needKey = true
		}
		v.mu.Unlock()
		v.refinePending.Store(false)
		return
	}

	requestKey := false
	v.mu.Lock()
	if v.done {
		v.mu.Unlock()
		return
	}
	if v.needKey {
		if !key {
			if time.Since(v.lastKeyReq) >= 500*time.Millisecond {
				v.lastKeyReq = time.Now()
				requestKey = true
			}
			v.mu.Unlock()
			if requestKey {
				if b := getBridge(); b != nil {
					b.VideoKeyframe(h)
				}
			}
			return
		}
		v.needKey = false
	}
	v.mu.Unlock()

	isRefine := key && v.refinePending.CompareAndSwap(true, false)
	if !isRefine {
		v.changeSeq.Add(1)
	}
	if captureUs <= 0 {
		captureUs = NowUs()
	}
	v.sink(data, key, captureUs, encUs)
}

// NotifyAndroidVideoStopped triggers automatic recovery (e.g. screen rotation or MediaProjection interruption).
func NotifyAndroidVideoStopped(handle int64, reason string) {
	videoMu.RLock()
	v := activeVideos[handle]
	videoMu.RUnlock()
	if v == nil {
		return
	}
	v.mu.Lock()
	if v.done || v.stoppedReason != "" {
		v.mu.Unlock()
		return
	}
	if reason == "" {
		reason = "capture stopped"
	}
	v.stoppedReason = reason
	f := v.onStop
	v.mu.Unlock()
	if f != nil {
		go f(reason)
	}
}

// ---- audio (not captured on Android host) ----

type AudioSink func(pcm []float32)

type Audio struct{}

func StartAudio(sink AudioSink) (*Audio, error) {
	return nil, errors.New("android audio capture unavailable")
}

func (a *Audio) Stop() {}

// ---- cursor (touch devices have no system cursor) ----

type CursorSink func(rgba []byte, w, h, hotX, hotY int)

type Cursor struct{}

func StartCursor(sink CursorSink) *Cursor { return &Cursor{} }
func (c *Cursor) Stop()                   {}
func CursorPos() (x, y int, visible bool) { return 0, 0, false }

// ---- input ----

func MouseAbs(display uint32, nx, ny float64) {
	if b := getBridge(); b != nil {
		b.MouseAbs(nx, ny)
	}
}

func MouseRel(dx, dy int) {
	if b := getBridge(); b != nil {
		b.MouseRel(dx, dy)
	}
}

func MouseButton(btn int, down bool) {
	if b := getBridge(); b != nil {
		b.MouseButton(btn, down)
	}
}

func MouseWheel(dx, dy int) {
	if b := getBridge(); b != nil {
		b.MouseWheel(dx, dy)
	}
}

func ReleaseAll() {
	if b := getBridge(); b != nil {
		b.ReleaseAll()
	}
}

func Key(hid uint16, down bool) {
	if b := getBridge(); b != nil {
		b.Key(hid, down)
	}
}

func Text(s string) {
	if b := getBridge(); b != nil {
		b.Text(s)
	}
}

func MobileNav(action string) {
	if b := getBridge(); b != nil {
		b.MobileNav(action)
	}
}

func Privacy(on bool) bool    { return false }
func BlockInput(on bool) bool { return false }

func Power(action int) bool {
	if b := getBridge(); b != nil {
		return b.Power(action)
	}
	return false
}

// ---- clipboard ----

func ClipSeq() int64 {
	if b := getBridge(); b != nil {
		return b.ClipSeq()
	}
	return 0
}

func ClipText() (string, bool) {
	if b := getBridge(); b != nil {
		return b.ClipText()
	}
	return "", false
}

func SetClipText(s string) {
	if b := getBridge(); b != nil {
		b.SetClipText(s)
	}
}

func ClipPNG() []byte   { return nil }
func SetClipPNG([]byte) {}

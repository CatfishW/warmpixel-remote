package host

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/pion/webrtc/v4"
)

func TestVideoQueueHasPendingKey(t *testing.T) {
	q := newVideoQueue()
	if q.hasPendingKey() {
		t.Fatal("empty queue should not report pending key")
	}
	q.offer([]byte{1, 2, 3}, true, 100, 10)
	if !q.hasPendingKey() {
		t.Fatal("expected pending key after keyframe offer")
	}
	f := q.take()
	if q.hasPendingKey() {
		t.Fatal("taken keyframe should clear pending key")
	}
	q.recycle(f)
	q.offer([]byte{4, 5}, false, 200, 10)
	if q.hasPendingKey() {
		t.Fatal("delta frame should not report pending key")
	}
}

func TestRandomLossGuardAndCongestionTrim(t *testing.T) {
	s := &Session{vs: videoState{W: 1920, H: 1080, FPS: 60, MaxKbps: 24000, Kbps: 10000}}
	s.sentKbps.Store(9000)
	s.lastSentFPS.Store(60)
	// Flat RTT (25 ms -> 27 ms, queuing delay 2 ms) + mild 3% wireless loss.
	s.observePath(25, false)
	s.observePath(27, false)
	s.lossPermille.Store(30)
	s.lossAt.Store(time.Now().UnixNano())

	// GCC suggests a sharp cliff drop to 4000 kbps; random-loss guard should hold >= 85% (8500 kbps).
	s.onBWE(4_000_000)
	if s.vs.Kbps < 8500 {
		t.Fatalf("random-loss guard failed: bitrate cliff-dropped to %d kbps, want >= 8500", s.vs.Kbps)
	}

	// Real congestion: queuing delay jumps by +50 ms (25 ms -> 75 ms).
	s.observePath(75, false)
	before := s.vs.Kbps
	s.onBWE(12_000_000)
	if s.vs.Kbps >= before {
		t.Fatalf("expected queuing delay trim below %d kbps, got %d", before, s.vs.Kbps)
	}
}

func TestH264OfferIncludesChromeHighProfile(t *testing.T) {
	sess := &Session{
		mime: webrtc.MimeTypeH264,
		vs:   videoState{W: 1920, H: 1080, FPS: 60, MaxKbps: 24000, Kbps: 10000},
	}
	if err := sess.buildAPI(); err != nil {
		t.Fatal(err)
	}
	pc, err := sess.api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	tr, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000}, "video", "wpr")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTrack(tr); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(offer.SDP, "profile-level-id=640034") {
		t.Fatalf("H.264 offer missing High profile 640034:\n%s", offer.SDP)
	}
	if !strings.Contains(offer.SDP, "profile-level-id=64003c") {
		t.Fatalf("H.264 offer missing High L6.0 profile 64003c:\n%s", offer.SDP)
	}
}

func TestAV1OfferUsesLevel51(t *testing.T) {
	sess := &Session{
		mime: webrtc.MimeTypeAV1,
		vs:   videoState{W: 3840, H: 2160, FPS: 60, MaxKbps: 90000, Kbps: 45000},
	}
	if err := sess.buildAPI(); err != nil {
		t.Fatal(err)
	}
	pc, err := sess.api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	tr, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeAV1, ClockRate: 90000}, "video", "wpr")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTrack(tr); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(offer.SDP, "level-idx=13;") {
		t.Fatalf("AV1 offer missing level-idx=13:\n%s", offer.SDP)
	}
}

func TestTickBitrateRampUnlocksUpgradedCeiling(t *testing.T) {
	s := &Session{vs: videoState{W: 3840, H: 2160, FPS: 60, MaxKbps: 90000, Kbps: 8000}}
	s.connected.Store(true)
	s.lanPath.Store(true)
	s.observePath(1, false)
	// Even with zero GCC onBWE callbacks and static/low traffic, LAN ramp climbs to 90 Mbps.
	for i := 0; i < 15; i++ {
		s.tickBitrateRamp()
	}
	if s.vs.Kbps != 90000 {
		t.Fatalf("LAN bitrate ramp stalled at %d kbps, want 90000", s.vs.Kbps)
	}

	// After real congestion sets brokenKbps=40000, ramp caps at 90% (36000) during cooldown.
	s.vs.Kbps = 20000
	s.brokenKbps.Store(40000)
	s.brokenAt.Store(time.Now().UnixNano())
	for i := 0; i < 10; i++ {
		s.tickBitrateRamp()
	}
	if s.vs.Kbps != 36000 {
		t.Fatalf("expected 90%% brokenKbps ceiling (36000), got %d", s.vs.Kbps)
	}
}

func TestApplyVideoRaisesBitrateOnCleanUpgrade(t *testing.T) {
	s := &Session{
		a:        &Agent{Cfg: &Config{S: Settings{}}},
		displays: []native.Display{{ID: 1, W: 3840, H: 2160, PW: 3840, PH: 2160, Primary: true, Refresh: 120}},
		vs:       videoState{Display: 1, W: 3840, H: 2160, FPS: 60, MaxKbps: 8000, Kbps: 8000, Cursor: "local"},
	}
	s.lanPath.Store(true)
	s.observePath(2, false)
	// Upgrade bitrate ceiling from 8 Mbps -> 90 Mbps without restarting capture.
	s.applyVideo(videoState{Display: 1, W: 3840, H: 2160, FPS: 60, MaxKbps: 90000, Cursor: "local", AspectW: 1179, AspectH: 2556})
	if s.vs.Kbps != 90000 {
		t.Fatalf("expected clean LAN upgrade to raise Kbps to 90000, got %d", s.vs.Kbps)
	}
	if s.vs.AspectW != 1179 || s.vs.AspectH != 2556 {
		t.Fatalf("expected AspectW/AspectH preserved, got %dx%d", s.vs.AspectW, s.vs.AspectH)
	}
}

func TestAdaptivePlayoutDelay(t *testing.T) {
	if got := encodePlayoutDelay(0, 0); got != [3]byte{0, 0, 0} {
		t.Fatalf("0/0 = %v", got)
	}
	if got := encodePlayoutDelay(0, 30); got != [3]byte{0, 0, 3} {
		t.Fatalf("0/30 = %v", got)
	}
	if got := encodePlayoutDelay(0, 60); got != [3]byte{0, 0, 6} {
		t.Fatalf("0/60 = %v", got)
	}
	lan := &Session{}
	lan.lanPath.Store(true)
	lan.observePath(1, false)
	if got := lan.playoutDelayExt(); got != [3]byte{0, 0, 0} {
		t.Fatalf("clean LAN playout-delay = %v, want 0/0", got)
	}
	wan := &Session{}
	wan.observePath(60, false)
	if got := wan.playoutDelayExt(); got != [3]byte{0, 0, 3} {
		t.Fatalf("moderate WAN playout-delay = %v, want 0/30ms", got)
	}
	wan.lossPermille.Store(40)
	wan.lossAt.Store(time.Now().UnixNano())
	if got := wan.playoutDelayExt(); got != [3]byte{0, 0, 6} {
		t.Fatalf("lossy WAN playout-delay = %v, want 0/60ms", got)
	}
}

func TestEarlyOnAnswerWithNilPCDoesNotPanic(t *testing.T) {
	s := &Session{id: "12345678", done: make(chan struct{})}
	s.onAnswer("v=0\r\n", "invalid")
	s.addRemoteICE(webrtc.ICECandidateInit{Candidate: "candidate:0 1 udp 1 127.0.0.1 9 typ host"})
}

func TestFileUploadConcurrentCancelAndWrite(t *testing.T) {
	s := &Session{done: make(chan struct{}), dc: map[uint16]*webrtc.DataChannel{}}
	fm := newFileManager(s)
	dir := t.TempDir()
	path := filepath.Join(dir, "part.bin")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	fm.mu.Lock()
	fm.put[42] = &upload{f: f, path: path, size: 1 << 20}
	fm.mu.Unlock()

	pkt := make([]byte, 4+1024)
	binary.LittleEndian.PutUint32(pkt, 42)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 64; i++ {
			fm.onData(pkt)
		}
	}()
	go func() {
		defer wg.Done()
		fm.closeAll()
	}()
	wg.Wait()
}

func stubMatchResHooks(t *testing.T, osName string, displays func() []native.Display, match func(uint32, int, int) bool, restore func(), startVideo func(*Session) error) {
	t.Helper()
	origOS, origDisp, origMatch, origRestore, origRel, origStart := hostOSFn, displaysFn, matchDisplayModeFn, restoreDisplayModesFn, releaseAllFn, startVideoFn
	hostOSFn = func() string { return osName }
	displaysFn = displays
	matchDisplayModeFn = match
	restoreDisplayModesFn = restore
	releaseAllFn = func() {}
	startVideoFn = startVideo
	t.Cleanup(func() {
		hostOSFn = origOS
		displaysFn = origDisp
		matchDisplayModeFn = origMatch
		restoreDisplayModesFn = origRestore
		releaseAllFn = origRel
		startVideoFn = origStart
	})
}

func TestMatchResNoDoubleRestartOnNonWindows(t *testing.T) {
	disp := []native.Display{{ID: 1, W: 2560, H: 1440, PW: 2560, PH: 1440, Primary: true, Refresh: 120}}
	matchCalls, restoreCalls, restarts := 0, 0, 0
	stubMatchResHooks(t, "darwin",
		func() []native.Display { return disp },
		func(uint32, int, int) bool { matchCalls++; return true },
		func() { restoreCalls++ },
		func(*Session) error { restarts++; return nil },
	)

	a := &Agent{Cfg: &Config{S: Settings{}}, sessions: map[string]*Session{}}
	k := &knock{
		sid:  "sess-macos-1",
		caps: caps{W: 2560, H: 1440, AspectW: 1179, AspectH: 2556, FPS: 60, MatchRes: true, Codecs: []string{"H264"}},
	}
	s, err := newSession(a, k, "temp", nil)
	if err != nil {
		t.Fatal(err)
	}
	if matchCalls != 0 || s.displayMatched || s.vs.MatchRes {
		t.Fatalf("non-Windows newSession must not match display: calls=%d displayMatched=%v vs.MatchRes=%v", matchCalls, s.displayMatched, s.vs.MatchRes)
	}

	// Client learns hello.caps.matchRes=false and sends video with matchRes:false.
	s.applyVideo(videoState{
		Display: s.vs.Display, W: s.vs.W, H: s.vs.H, FPS: s.vs.FPS,
		MaxKbps: s.vs.MaxKbps, Cursor: s.vs.Cursor, MatchRes: false,
	})
	if restoreCalls != 0 || restarts != 0 {
		t.Fatalf("non-Windows applyVideo(matchRes:false) triggered spurious restore=%d or restart=%d", restoreCalls, restarts)
	}

	s.Close("done")
	if restoreCalls != 0 {
		t.Fatalf("non-Windows Close() called RestoreDisplayModes %d times", restoreCalls)
	}
}

func TestMatchResWindowsTrackingAndRestore(t *testing.T) {
	nativeDisp := []native.Display{{ID: 1, W: 3440, H: 1440, PW: 3440, PH: 1440, Primary: true, Refresh: 120}}
	matchedDisp := []native.Display{{ID: 1, W: 2560, H: 1440, PW: 2560, PH: 1440, Primary: true, Refresh: 120}}

	t.Run("AlreadyMatchedDoesNotRestoreOrRestart", func(t *testing.T) {
		matchCalls, restoreCalls, restarts := 0, 0, 0
		var gotW, gotH int
		stubMatchResHooks(t, "windows",
			func() []native.Display { return nativeDisp },
			func(_ uint32, w, h int) bool { matchCalls++; gotW, gotH = w, h; return false },
			func() { restoreCalls++ },
			func(*Session) error { restarts++; return nil },
		)

		a := &Agent{Cfg: &Config{S: Settings{}}, sessions: map[string]*Session{}}
		k := &knock{
			sid:  "sess-win-nomatch",
			caps: caps{W: 3440, H: 1440, AspectW: 2560, AspectH: 1440, FPS: 60, MatchRes: true, Codecs: []string{"H264"}},
		}
		s, err := newSession(a, k, "temp", nil)
		if err != nil {
			t.Fatal(err)
		}
		if matchCalls != 1 || gotW != 2560 || gotH != 1440 {
			t.Fatalf("expected MatchDisplayMode(2560,1440) once, got calls=%d (%dx%d)", matchCalls, gotW, gotH)
		}
		if s.displayMatched {
			t.Fatal("displayMatched should be false when MatchDisplayMode returned false")
		}
		if !s.vs.MatchRes {
			t.Fatal("vs.MatchRes should reflect enabled Windows preference")
		}

		// Disabling matchRes when no mode switch happened must not restore or restart capture.
		s.applyVideo(videoState{
			Display: s.vs.Display, W: s.vs.W, H: s.vs.H, FPS: s.vs.FPS,
			MaxKbps: s.vs.MaxKbps, Cursor: s.vs.Cursor, MatchRes: false,
		})
		if restoreCalls != 0 || restarts != 0 || s.vs.MatchRes {
			t.Fatalf("spurious restore=%d restart=%d vs.MatchRes=%v when display was never switched", restoreCalls, restarts, s.vs.MatchRes)
		}

		s.Close("done")
		if restoreCalls != 0 {
			t.Fatalf("Close() called RestoreDisplayModes %d times when display was never switched", restoreCalls)
		}
	})

	t.Run("SwitchedModeRestoresOnToggleAndPreservesAcrossNoopUpdate", func(t *testing.T) {
		switched := false
		matchCalls, restoreCalls, restarts := 0, 0, 0
		stubMatchResHooks(t, "windows",
			func() []native.Display {
				if switched {
					return matchedDisp
				}
				return nativeDisp
			},
			func(_ uint32, _, _ int) bool {
				matchCalls++
				if !switched {
					switched = true
					return true
				}
				return false
			},
			func() { restoreCalls++; switched = false },
			func(*Session) error { restarts++; return nil },
		)

		a := &Agent{Cfg: &Config{S: Settings{}}, sessions: map[string]*Session{}}
		k := &knock{
			sid:  "sess-win-switch",
			caps: caps{W: 2560, H: 1440, AspectW: 1600, AspectH: 900, FPS: 60, MatchRes: true, Codecs: []string{"H264"}},
		}
		s, err := newSession(a, k, "temp", nil)
		if err != nil {
			t.Fatal(err)
		}
		if !s.displayMatched || s.vs.W != 2560 || s.vs.H != 1440 {
			t.Fatalf("expected switched mode 2560x1440 with displayMatched=true, got %dx%d matched=%v", s.vs.W, s.vs.H, s.displayMatched)
		}

		// Subsequent video message keeping matchRes:true finds mode already matched -> no restart, displayMatched preserved.
		s.applyVideo(videoState{
			Display: s.vs.Display, W: s.vs.W, H: s.vs.H, AspectW: 1600, AspectH: 900,
			FPS: s.vs.FPS, MaxKbps: s.vs.MaxKbps, Cursor: s.vs.Cursor, MatchRes: true,
		})
		if restarts != 0 || restoreCalls != 0 || !s.displayMatched {
			t.Fatalf("steady matchRes:true caused restarts=%d restore=%d displayMatched=%v", restarts, restoreCalls, s.displayMatched)
		}

		// Turning matchRes off restores once and restarts capture for the restored ultrawide display.
		s.applyVideo(videoState{
			Display: s.vs.Display, W: 2560, H: 1440, FPS: s.vs.FPS,
			MaxKbps: s.vs.MaxKbps, Cursor: s.vs.Cursor, MatchRes: false,
		})
		if restoreCalls != 1 || restarts != 1 || s.displayMatched || s.displays[0].W != 3440 {
			t.Fatalf("expected restore=1 restart=1 displayMatched=false displayW=3440, got restore=%d restart=%d matched=%v displayW=%d", restoreCalls, restarts, s.displayMatched, s.displays[0].W)
		}

		// Second applyVideo(matchRes:false) with the same viewport must not restore or restart again.
		s.applyVideo(videoState{
			Display: s.vs.Display, W: 2560, H: 1440, FPS: s.vs.FPS,
			MaxKbps: s.vs.MaxKbps, Cursor: s.vs.Cursor, MatchRes: false,
		})
		if restoreCalls != 1 || restarts != 1 {
			t.Fatalf("duplicate restore/restart on repeated matchRes:false: restore=%d restart=%d", restoreCalls, restarts)
		}

		s.Close("done")
		if restoreCalls != 1 {
			t.Fatalf("Close() restored already-restored display: restore=%d", restoreCalls)
		}
	})

	t.Run("CloseRestoresWhenStillMatched", func(t *testing.T) {
		switched := false
		restoreCalls := 0
		stubMatchResHooks(t, "windows",
			func() []native.Display {
				if switched {
					return matchedDisp
				}
				return nativeDisp
			},
			func(uint32, int, int) bool { switched = true; return true },
			func() { restoreCalls++; switched = false },
			func(*Session) error { return nil },
		)

		a := &Agent{Cfg: &Config{S: Settings{}}, sessions: map[string]*Session{}}
		k := &knock{
			sid:  "sess-win-close",
			caps: caps{W: 2560, H: 1440, AspectW: 1600, AspectH: 900, FPS: 60, MatchRes: true, Codecs: []string{"H264"}},
		}
		s, err := newSession(a, k, "temp", nil)
		if err != nil {
			t.Fatal(err)
		}
		if !s.displayMatched {
			t.Fatal("expected displayMatched=true")
		}
		s.Close("done")
		if restoreCalls != 1 || s.displayMatched {
			t.Fatalf("Close() expected restore=1 displayMatched=false, got restore=%d matched=%v", restoreCalls, s.displayMatched)
		}
	})

	t.Run("ViewOnlyNeverMatchesOrRestores", func(t *testing.T) {
		matchCalls, restoreCalls, restarts := 0, 0, 0
		stubMatchResHooks(t, "windows",
			func() []native.Display { return nativeDisp },
			func(uint32, int, int) bool { matchCalls++; return true },
			func() { restoreCalls++ },
			func(*Session) error { restarts++; return nil },
		)

		a := &Agent{Cfg: &Config{S: Settings{}}, sessions: map[string]*Session{}}
		k := &knock{
			sid:  "sess-win-view",
			caps: caps{View: true, W: 3440, H: 1440, AspectW: 1600, AspectH: 900, FPS: 60, MatchRes: true, Codecs: []string{"H264"}},
		}
		s, err := newSession(a, k, "temp", nil)
		if err != nil {
			t.Fatal(err)
		}
		s.applyVideo(videoState{
			Display: s.vs.Display, W: s.vs.W, H: s.vs.H, FPS: s.vs.FPS,
			MaxKbps: s.vs.MaxKbps, Cursor: "embed", MatchRes: true,
		})
		s.applyVideo(videoState{
			Display: s.vs.Display, W: s.vs.W, H: s.vs.H, FPS: s.vs.FPS,
			MaxKbps: s.vs.MaxKbps, Cursor: "embed", MatchRes: false,
		})
		s.Close("done")
		if matchCalls != 0 || restoreCalls != 0 || restarts != 0 || s.displayMatched || s.vs.MatchRes {
			t.Fatalf("ViewOnly touched display mode: match=%d restore=%d restarts=%d displayMatched=%v vs.MatchRes=%v",
				matchCalls, restoreCalls, restarts, s.displayMatched, s.vs.MatchRes)
		}
	})
}

package host

import (
	"testing"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/pion/webrtc/v4"
)

func TestMotionCadenceChangesWithoutResizeOrCaptureRestart(t *testing.T) {
	s := &Session{vs: videoState{W: 1990, H: 1242, FPS: 240, Kbps: 22600, MaxKbps: 60000, Motion: true}}
	s.sentKbps.Store(18500)
	s.lastSentFPS.Store(238)
	if got := s.tickMotion(); got != 240 {
		t.Fatalf("reacted to one burst: %d", got)
	}
	if got := s.tickMotion(); got != 90 {
		t.Fatalf("motion encoder cap: got %d", got)
	}
	if s.vs.W != 1990 || s.vs.H != 1242 || s.vs.FPS != 240 {
		t.Fatalf("motion mutated requested video state: %+v", s.vs)
	}
	s.vs.Kbps = 60000
	for i := 0; i < 35; i++ {
		s.tickMotion()
	}
	if got := s.tickMotion(); got != 240 {
		t.Fatalf("did not recover to 240, got %d", got)
	}
}

func TestMotionMaintains4KAtExcessiveRefresh(t *testing.T) {
	d := native.Display{PW: 3840, PH: 2160}
	for _, fps := range []int{240, 120, 90, 45} {
		w, h, cap := videoEnvelope(d, 3840, 2160, fps, true)
		if w != 3840 || h != 2160 || cap != min(fps, 120) {
			t.Fatalf("4K@%d -> %dx%d@%d", fps, w, h, cap)
		}
	}
	w, h, cap := videoEnvelope(d, 3840, 2160, 240, false)
	if cap != 240 || w*h > 3840*2160/2 {
		t.Fatalf("refresh-first envelope: %dx%d@%d", w, h, cap)
	}
}

func TestStableDistantRelayAndDeepQueueDrain(t *testing.T) {
	s := &Session{vs: videoState{W: 1990, H: 1242, FPS: 240, Motion: true, Kbps: 22600, MaxKbps: 60000}}
	s.connected.Store(true)
	s.sentKbps.Store(18500)
	s.lastSentFPS.Store(238)
	s.observePathFromICE(218, true)
	s.observePathFromICE(220, true)
	s.onBWE(4_000_000)
	if s.slowPath.Load() || s.vs.Kbps != 22600 {
		t.Fatalf("stable long-haul relayed path collapsed to %d", s.vs.Kbps)
	}
	s.observePathFromICE(1566, true)
	s.tickBitrateRamp() // must drain even if GCC produces no new estimate
	if kb := s.vs.Kbps; kb < 22600*55/100 || kb > 22600*70/100 {
		t.Fatalf("deep queue cut: %d", kb)
	}
	after := s.vs.Kbps
	for i := 0; i < 20; i++ {
		s.onBWE(100_000_000)
	}
	if s.vs.Kbps != after {
		t.Fatal("multiple cuts per feedback interval")
	}
	s.minRTTAt.Store(time.Now().Add(-35 * time.Second).UnixNano())
	s.observePathFromICE(1580, true)
	if s.queueDelay.Load() < 1200 {
		t.Fatal("absorbed an active queue into the baseline")
	}
	s.observePathFromICE(222, true)
	s.tickBitrateRamp()
	if s.vs.Kbps <= after {
		t.Fatal("clean long-haul path never recovered")
	}
}

func TestSelectedPairChangesAndStaleProbes(t *testing.T) {
	s := &Session{}
	p := webrtc.ICECandidatePairStats{ID: "wan", CurrentRoundTripTime: 0.018, ResponsesReceived: 1}
	s.observeSelectedPair(p, false)
	s.iceRTTAt.Store(time.Now().Add(-7 * time.Second).UnixNano())
	s.observeSelectedPair(p, false)
	s.observeClientDelivery(90, false)
	if s.queueDelay.Load() != 72 {
		t.Fatal("a repeated ICE sample suppressed fresh feedback")
	}
	p.ID = "relay"
	p.CurrentRoundTripTime = 0.218
	s.observeSelectedPair(p, true)
	if s.slowPath.Load() || s.queueDelay.Load() != 0 || s.pathRTT.Load() != 218 {
		t.Fatal("old path's queue survived renomination")
	}
}

func TestLongPathPacerBoundsOptimisticBurst(t *testing.T) {
	pace, _, _ := framePacing(false, false, false, 10000, 250000, 100)
	if pace > 20000 || pace < 10000 {
		t.Fatalf("burst pacing %d kbps", pace)
	}
}

func TestMildWirelessLossDoesNotCompoundPerTWCCCallback(t *testing.T) {
	s := &Session{vs: videoState{Kbps: 20000, MaxKbps: 60000}}
	s.observePathFromICE(200, true)
	s.sentKbps.Store(18000)
	s.lastSentFPS.Store(90)
	s.lossPermille.Store(25)
	s.lossAt.Store(time.Now().UnixNano())
	for i := 0; i < 50; i++ {
		s.onBWE(4_000_000)
	}
	if s.vs.Kbps != 17000 {
		t.Fatalf("one report should cause one 15%% trim, got %d", s.vs.Kbps)
	}
	s.observePathFromICE(400, true)
	s.onBWE(25_000_000)
	if s.vs.Kbps >= 17000 {
		t.Fatal("mild trim blocked an emergency cut")
	}
}

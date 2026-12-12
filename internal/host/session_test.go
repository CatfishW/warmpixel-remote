package host

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

func TestStartVideoCloseRaceAfterStopPreventsZombieCapture(t *testing.T) {
	origOpen, origStop, origRel := openVideoFn, stopVideoFn, releaseAllFn
	t.Cleanup(func() {
		openVideoFn, stopVideoFn, releaseAllFn = origOpen, origStop, origRel
	})
	releaseAllFn = func() {}

	var opens, stops atomic.Int32
	s := &Session{
		id:      "race-close-stop",
		done:    make(chan struct{}),
		dc:      map[uint16]*webrtc.DataChannel{},
		video:   &native.Video{},
		mime:    webrtc.MimeTypeH265,
		vs:      videoState{W: 2560, H: 1440, FPS: 60, Kbps: 20000, MaxKbps: 60000},
		frameQueue: newVideoQueue(),
	}
	stopVideoFn = func(_ *native.Video) {
		stops.Add(1)
		// Simulate Close() arriving while old.Stop() is blocking on hardware teardown.
		s.closed.Store(true)
	}
	openVideoFn = func(_ native.VideoConfig, _ native.VideoSink) (*native.Video, error) {
		opens.Add(1)
		return &native.Video{}, nil
	}

	if err := s.startVideo(); err != nil {
		t.Fatalf("startVideo returned unexpected error: %v", err)
	}
	if stops.Load() != 1 {
		t.Fatalf("expected old.Stop once, got %d", stops.Load())
	}
	if opens.Load() != 0 {
		t.Fatalf("startVideo spawned zombie capture after Close(): opens=%d", opens.Load())
	}
	if s.video != nil {
		t.Fatal("closed session must not retain a video handle")
	}
}

func TestStartVideoCloseRaceDuringOpenStopsZombie(t *testing.T) {
	origOpen, origStop := openVideoFn, stopVideoFn
	t.Cleanup(func() {
		openVideoFn, stopVideoFn = origOpen, origStop
	})

	var stops atomic.Int32
	s := &Session{
		id:         "race-close-open",
		done:       make(chan struct{}),
		dc:         map[uint16]*webrtc.DataChannel{},
		mime:       webrtc.MimeTypeH265,
		vs:         videoState{W: 2560, H: 1440, FPS: 60, Kbps: 20000, MaxKbps: 60000},
		frameQueue: newVideoQueue(),
	}
	openVideoFn = func(_ native.VideoConfig, _ native.VideoSink) (*native.Video, error) {
		s.closed.Store(true)
		return &native.Video{}, nil
	}
	stopVideoFn = func(_ *native.Video) {
		stops.Add(1)
	}

	if err := s.startVideo(); err != nil {
		t.Fatalf("startVideo returned unexpected error: %v", err)
	}
	if stops.Load() != 1 {
		t.Fatalf("expected newly opened zombie video to be stopped once, got %d", stops.Load())
	}
	if s.video != nil {
		t.Fatal("closed session must not retain newly opened video")
	}
}

func TestOnBWERateLimitsCongestionCutAndPreservesHigherBrokenKbps(t *testing.T) {
	s := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 25000}}
	s.sentKbps.Store(18000)
	s.lastSentFPS.Store(60)
	s.observePathFromICE(18, true)
	// Spike queueDelay to 42 ms (>= 35 ms real congestion threshold).
	s.observePathFromICE(60, true)

	// 10 rapid TWCC callbacks inside the same 1.5 s window must perform only ONE cut.
	for i := 0; i < 10; i++ {
		s.onBWE(20_000_000)
	}
	wantFirst := 25000 * 85 / 100 // 21250 -> capped by min(19000, 21250)=19000, floored at 75%=18750
	if s.vs.Kbps != 19000 {
		t.Fatalf("expected single controlled cut to 19000 kbps (<= %d), got %d", wantFirst, s.vs.Kbps)
	}
	if got := s.brokenKbps.Load(); got != 25000 {
		t.Fatalf("expected brokenKbps=25000, got %d", got)
	}

	// Simulate 1.6 s passing with persistent congestion: a second cut is allowed,
	// but brokenKbps must NOT be overwritten downward from 25000 to 19000.
	s.lastCutAt.Store(time.Now().Add(-1600 * time.Millisecond).UnixNano())
	s.sentKbps.Store(14000)
	s.onBWE(10_000_000)
	if s.vs.Kbps >= 19000 {
		t.Fatalf("expected second cut after 1.5 s cooldown, still at %d", s.vs.Kbps)
	}
	if s.vs.Kbps < 19000*75/100 {
		t.Fatalf("delay-only cut cliff-dropped below 75%%: got %d", s.vs.Kbps)
	}
	if got := s.brokenKbps.Load(); got != 25000 {
		t.Fatalf("brokenKbps was overwritten downward during same episode: got %d, want 25000", got)
	}
}

func TestObservePathIgnoresClientDeliveryRTTWhenICEFresh(t *testing.T) {
	s := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 10000}}
	s.connected.Store(true)
	s.observePathFromICE(18, true)

	// Simulated JS/WebGL/SCTP ping stall (+42 ms) arrives via client delivery:
	// must be ignored because Pion ICE RTT is fresh.
	s.observeClientDelivery(60, true)
	if got := s.pathRTT.Load(); got != 18 {
		t.Fatalf("client delivery polluted fresh ICE pathRTT: got %d, want 18", got)
	}
	if got := s.queueDelay.Load(); got != 0 {
		t.Fatalf("client delivery polluted queueDelay: got %d, want 0", got)
	}

	// Because queueDelay stays 0, tickBitrateRamp keeps climbing cleanly.
	s.tickBitrateRamp()
	if s.vs.Kbps <= 10000 {
		t.Fatalf("tickBitrateRamp stalled after ignored delivery RTT: got %d", s.vs.Kbps)
	}

	// When ICE RTT becomes stale (>5 s old), client delivery fallback still works.
	s.iceRTTAt.Store(time.Now().Add(-6 * time.Second).UnixNano())
	s.observeClientDelivery(32, true)
	if got := s.pathRTT.Load(); got != 32 {
		t.Fatalf("stale ICE RTT should fall back to client delivery RTT: got %d, want 32", got)
	}
}

func TestOnBWEAndTickBitrateRampCleanRelayRecovery(t *testing.T) {
	s := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 5700}}
	s.connected.Store(true)
	s.observePathFromICE(18, true) // 18 ms Virginia relay, 0% loss

	// 1. Clean 18 ms relay must climb briskly from 5.7 Mbps to >= 45 Mbps within 8 ticks.
	for i := 0; i < 8; i++ {
		s.tickBitrateRamp()
	}
	if s.vs.Kbps < 45000 {
		t.Fatalf("clean 18 ms relay ramped too slowly: got %d kbps, want >= 45000", s.vs.Kbps)
	}

	// 2. Stale Pion GCC callback (5.7 Mbps) during motion on a clean path (qd=14 < 20, rtt=32 <= 80)
	// must NEVER drag s.vs.Kbps back down.
	s.observePathFromICE(32, true) // minRTT=18 -> qd=14 ms
	before := s.vs.Kbps
	s.sentKbps.Store(int64(before * 80 / 100))
	s.onBWE(5_700_000)
	if s.vs.Kbps < before {
		t.Fatalf("stale Pion GCC dragged clean path down from %d to %d kbps", before, s.vs.Kbps)
	}

	// 3. Mild RTT wobble (qd=26 < 35) while app-limited (sent < 50% of cur) must hold bitrate.
	s.observePathFromICE(44, true) // minRTT=18 -> qd=26 ms
	s.sentKbps.Store(int64(before * 30 / 100))
	s.onBWE(5_700_000)
	if s.vs.Kbps < before {
		t.Fatalf("app-limited mild wobble dropped bitrate from %d to %d kbps", before, s.vs.Kbps)
	}

	// 4. reportedBWE reflects effective post-ramp target on clean links even when rawBWE is stale.
	s.observePathFromICE(18, true) // qd=0
	if got := s.reportedBWE(5700, s.vs.Kbps, 1000, 0); got != s.vs.Kbps {
		t.Fatalf("reportedBWE = %d, want post-ramp target %d", got, s.vs.Kbps)
	}
}

func TestRefineSettledDeduplicatesWindowsBitrateAndRefine(t *testing.T) {
	origOS, origBitrate, origRefine := hostOSFn, setBitrateFn, refineVideoFn
	t.Cleanup(func() {
		hostOSFn, setBitrateFn, refineVideoFn = origOS, origBitrate, origRefine
	})

	var bitrates, refines int
	setBitrateFn = func(_ *native.Video, _ int) { bitrates++ }
	refineVideoFn = func(_ *native.Video) { refines++ }

	v := &native.Video{}
	vs := videoState{W: 2560, H: 1440, FPS: 60, Kbps: 15000, MaxKbps: 60000, Detail: true}
	s := &Session{vs: vs}

	// On Windows: v.Refine() alone runs; never pairs SetBitrate(stillBudget) + Refine().
	hostOSFn = func() string { return "windows" }
	s.refineSettled(v, vs)
	s.refineSettled(v, vs)
	if bitrates != 0 || refines != 2 {
		t.Fatalf("windows refineSettled called bitrates=%d refines=%d, want 0 and 2", bitrates, refines)
	}

	// On non-Windows in Detail mode: stillBudget fires once per burst, not every tick.
	bitrates, refines = 0, 0
	hostOSFn = func() string { return "darwin" }
	s.refineSettled(v, vs)
	s.refineSettled(v, vs)
	if bitrates != 1 || refines != 2 {
		t.Fatalf("darwin detail refineSettled called bitrates=%d refines=%d, want 1 and 2", bitrates, refines)
	}
}

func TestOnBWESevereCongestionNeverRampsUpOrOscillates(t *testing.T) {
	// Case 1: High queueDelay (>= 35 ms) with Pion GCC reporting high bps (> cur).
	// Tick 1 cuts 10000 -> 8500; subsequent callbacks within 1.5 s must NOT ramp back to 9000.
	s := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 10000}}
	s.sentKbps.Store(6000)
	s.lastSentFPS.Store(60)
	s.observePathFromICE(20, true)
	s.observePathFromICE(60, true) // qd = 40 ms

	s.onBWE(20_000_000)
	if s.vs.Kbps != 8500 {
		t.Fatalf("expected initial severe-congestion cut to 8500, got %d", s.vs.Kbps)
	}
	for i := 0; i < 10; i++ {
		s.onBWE(20_000_000)
		if s.vs.Kbps != 8500 {
			t.Fatalf("oscillated/ramped during severe congestion cooldown (iter %d): got %d, want 8500", i, s.vs.Kbps)
		}
	}

	// Case 2: Severe packet loss (>= 5.5%) with flat RTT and high GCC bps must NEVER ramp upward.
	s2 := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 10000}}
	s2.sentKbps.Store(6000)
	s2.lastSentFPS.Store(60)
	s2.observePathFromICE(20, true) // qd = 0 ms
	s2.lossPermille.Store(60)       // 6.0% loss
	s2.lossAt.Store(time.Now().UnixNano())
	s2.onBWE(25_000_000)
	if s2.vs.Kbps > 10000 {
		t.Fatalf("ramped upward during >=5.5%% severe loss: got %d, want <= 10000", s2.vs.Kbps)
	}
}

func TestOnBWECleanLongHaulWANNoSawtooth(t *testing.T) {
	// Clean direct WAN at 120 ms RTT (80 < rtt < 240, not slowPath, 0% loss, qd=0):
	// tickBitrateRamp raises Kbps, and stale low Pion GCC rawBWE must NOT drag it back down.
	s := &Session{vs: videoState{W: 2560, H: 1440, FPS: 60, MaxKbps: 60000, Kbps: 10000}}
	s.connected.Store(true)
	s.observePathFromICE(120, false)
	s.sentKbps.Store(8000) // >= 50% of cur so app-limited guard does not trigger

	s.tickBitrateRamp()
	ramped := s.vs.Kbps
	if ramped <= 10000 {
		t.Fatalf("expected clean 120 ms WAN to ramp above 10000, got %d", ramped)
	}
	s.sentKbps.Store(int64(ramped * 70 / 100))
	s.onBWE(6_000_000) // stale low Pion GCC estimate
	if s.vs.Kbps < ramped {
		t.Fatalf("clean 120 ms WAN sawtoothed down from %d to %d on stale GCC", ramped, s.vs.Kbps)
	}
	if got := s.reportedBWE(6000, s.vs.Kbps, int64(ramped*70/100), 0); got != s.vs.Kbps {
		t.Fatalf("reportedBWE on clean 120 ms WAN = %d, want %d", got, s.vs.Kbps)
	}
}

func TestBuildAPIConcurrentCloseReleasesMappedMuxLease(t *testing.T) {
	var ips atomic.Value
	ips.Store([]string{"192.168.1.30"})
	mux := &fakeUDPMux{}
	a := &Agent{
		nat: natManager{
			lanIPsFn: func() []string { return ips.Load().([]string) },
			newMuxFn: func(port int) (ice.UDPMux, error) {
				if ips.Load().([]string)[0] == "192.168.1.30" {
					return mux, nil
				}
				return &fakeUDPMux{}, nil
			},
			mapUPnPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "203.0.113.88", localPort, true
			},
			mapPMPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "", 0, false
			},
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a.nat.ensure(ctx)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if ip, p := a.nat.mappedEndpoint(); ip == "203.0.113.88" && p == 47471 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Simulate Close() having already marked the session closed before buildAPI acquires the mux lease.
	s := &Session{id: "closed-during-buildapi", a: a, done: make(chan struct{})}
	s.closed.Store(true)
	if err := s.buildAPI(); err == nil {
		t.Fatal("expected buildAPI to fail on closed session")
	}
	if s.releaseMux != nil {
		t.Fatal("closed session must not retain releaseMux")
	}

	// Switch network to retire mux: if refs leaked, mux would NOT close immediately.
	ips.Store([]string{"10.2.3.4"})
	a.nat.ensure(ctx)
	if got := mux.closed.Load(); got != 1 {
		t.Fatalf("retired mux leaked refcount after closed buildAPI: closed=%d, want 1", got)
	}
}

func TestNextVideoTimestampWallClockAndMonotonicity(t *testing.T) {
	// Variable frame-rate capture: 90 kHz RTP clock advances by true wall-clock capture delta.
	ts0, cap0 := nextVideoTimestamp(1_000_000, 1_000_500, 0, false)
	if cap0 != 1_000_000 || ts0 != 90_000 {
		t.Fatalf("ts0=%d cap0=%d, want 90000 and 1000000", ts0, cap0)
	}
	// 5 fps gap (200 ms -> +18000 ticks)
	ts5, _ := nextVideoTimestamp(1_200_000, 1_201_000, ts0, true)
	if ts5-ts0 != 18_000 {
		t.Fatalf("5fps delta=%d, want 18000", ts5-ts0)
	}
	// 60 fps gap (16667 us -> +1500 ticks)
	ts60, _ := nextVideoTimestamp(1_216_667, 1_217_000, ts5, true)
	if ts60-ts5 != 1_500 {
		t.Fatalf("60fps delta=%d, want 1500", ts60-ts5)
	}
	// 120 fps gap (8333 us -> +750 ticks)
	ts120, _ := nextVideoTimestamp(1_225_000, 1_225_500, ts60, true)
	if ts120-ts60 != 750 {
		t.Fatalf("120fps delta=%d, want 750", ts120-ts60)
	}
	// Duplicate or slightly backwards capture timestamp must still strictly advance (+1).
	tsDup, _ := nextVideoTimestamp(1_225_000, 1_226_000, ts120, true)
	if tsDup != ts120+1 {
		t.Fatalf("duplicate capUs produced ts=%d, want %d", tsDup, ts120+1)
	}
	tsBack, _ := nextVideoTimestamp(1_220_000, 1_227_000, tsDup, true)
	if tsBack != tsDup+1 {
		t.Fatalf("backwards capUs produced ts=%d, want %d", tsBack, tsDup+1)
	}
	// Missing capture timestamp (<= 0) falls back to nowUs.
	tsZero, capZero := nextVideoTimestamp(0, 2_000_000, tsBack, true)
	if capZero != 2_000_000 || tsZero != 180_000 {
		t.Fatalf("zero capUs produced ts=%d cap=%d, want 180000 and 2000000", tsZero, capZero)
	}
	// uint32 wraparound stays strictly monotonic.
	tsWrap, _ := nextVideoTimestamp(10, 10, ^uint32(0), true)
	if tsWrap != 0 {
		t.Fatalf("wraparound ts=%d, want 0", tsWrap)
	}
}

func TestFramePacingZeroJitterForFastCleanMotionAndSmoothBursts(t *testing.T) {
	// LAN: never paces.
	if pace, _, _ := framePacing(true, false, true, 60000, 100000, 200); pace != 0 {
		t.Fatalf("LAN should not pace, got paceKbps=%d", pace)
	}
	// Clean low-RTT relay/WAN: normal 60-120 FPS delta frames (<=28 pkts / ~33KB) incur 0 ms pacing.
	if pace, _, _ := framePacing(false, false, true, 50000, 80000, 24); pace != 0 {
		t.Fatalf("fastClean 24-pkt delta should not pace, got paceKbps=%d", pace)
	}
	// Large keyframes / heavy motion (>28 pkts) pace cleanly in 8-pkt groups with 24-pkt burst.
	pace, burst, grp := framePacing(false, false, true, 50000, 60000, 120)
	if pace != 60000*280/100 || burst != 24 || grp != 8 {
		t.Fatalf("fastClean burst pacing = (%d, %d, %d), want (%d, 24, 8)", pace, burst, grp, 60000*280/100)
	}
	// Slow/congested path still paces tightly above 3 packets.
	pace, burst, grp = framePacing(false, true, false, 10000, 4000, 10)
	if pace != 4000*120/100 || burst != 4 || grp != paceGroup {
		t.Fatalf("slow pacing = (%d, %d, %d), want (%d, 4, %d)", pace, burst, grp, 4000*120/100, paceGroup)
	}
}

func TestAutoKbpsForCodecAndRelayBitrateCeiling(t *testing.T) {
	// 3440x1440 H.265 auto bitrate stays in visually-lossless 34-55 Mbps sweet spot across 60-120 FPS.
	hevc60 := autoKbpsForCodec(3440, 1440, 60, native.CodecHEVC)
	hevc120 := autoKbpsForCodec(3440, 1440, 120, native.CodecHEVC)
	h264_120 := autoKbpsForCodec(3440, 1440, 120, native.CodecH264)
	if hevc60 < 30000 || hevc60 > 40000 {
		t.Fatalf("HEVC 3440x1440@60 autoKbps = %d, want [30000..40000]", hevc60)
	}
	if hevc120 <= hevc60 || hevc120 > 60000 {
		t.Fatalf("HEVC 3440x1440@120 autoKbps = %d, want (%d..60000] (sub-linear)", hevc120, hevc60)
	}
	if hevc120 >= h264_120 {
		t.Fatalf("HEVC autoKbps (%d) should stay below H.264 (%d)", hevc120, h264_120)
	}

	// On a TURN relay, even with Original preset (150 Mbps MaxKbps), H.265 auto-ramp caps at 60 Mbps.
	s := &Session{
		codec: native.CodecHEVC,
		vs:    videoState{W: 3440, H: 1440, FPS: 120, MaxKbps: 150000, Kbps: 30000},
	}
	s.connected.Store(true)
	s.observePathFromICE(21, true) // 21 ms TURN relay
	s.sentKbps.Store(25000)
	s.onBWE(100_000_000) // GCC estimates 100 Mbps
	if s.vs.Kbps != 60000 {
		t.Fatalf("TURN relay HEVC onBWE(100 Mbps) got %d kbps, want capped 60000", s.vs.Kbps)
	}
	for i := 0; i < 10; i++ {
		s.tickBitrateRamp()
	}
	if s.vs.Kbps != 60000 {
		t.Fatalf("TURN relay HEVC tickBitrateRamp exceeded cap: got %d, want 60000", s.vs.Kbps)
	}

	// On LAN, full 150 Mbps ceiling remains unlocked.
	s.lanPath.Store(true)
	s.observePathFromICE(2, false)
	s.onBWE(160_000_000)
	if s.vs.Kbps != 150000 {
		t.Fatalf("LAN HEVC should unlock full MaxKbps 150000, got %d", s.vs.Kbps)
	}
}

func TestRefreshCapNormalizationAndFPSUpgrade(t *testing.T) {
	// Truncated Windows DEVMODEW refresh rates (59/119/143) must not clamp 60/120/144 requests down by 1 fps.
	if normalizeRefreshCap(59) != 60 || normalizeRefreshCap(119) != 120 || normalizeRefreshCap(143) != 144 {
		t.Fatalf("unexpected normalizeRefreshCap: 59->%d 119->%d 143->%d",
			normalizeRefreshCap(59), normalizeRefreshCap(119), normalizeRefreshCap(143))
	}

	origStart := startVideoFn
	t.Cleanup(func() { startVideoFn = origStart })
	restarts := 0
	startVideoFn = func(*Session) error { restarts++; return nil }

	s := &Session{
		a:        &Agent{Cfg: &Config{S: Settings{}}},
		codec:    native.CodecHEVC,
		displays: []native.Display{{ID: 1, W: 3440, H: 1440, PW: 3440, PH: 1440, Primary: true, Refresh: 143}},
		caps:     caps{W: 3440, H: 1440, FPS: 120, Codecs: []string{"H265"}},
	}
	initVS := s.initialVideo()
	if initVS.FPS != 120 {
		t.Fatalf("120Hz client on 143Hz display got initial FPS=%d, want 120", initVS.FPS)
	}
	s.caps.FPS = 144
	if got := s.initialVideo().FPS; got != 144 {
		t.Fatalf("144Hz client on 143Hz (143.85Hz) display got FPS=%d, want 144", got)
	}

	// Upgrading 60 -> 120 FPS in applyVideo updates live without restarting capture and unlocks bitrate.
	s.vs = videoState{Display: 1, W: 3440, H: 1440, FPS: 60, MaxKbps: 35000, Kbps: 20000, Cursor: "local"}
	s.observePathFromICE(21, true)
	s.applyVideo(videoState{Display: 1, W: 3440, H: 1440, FPS: 120, MaxKbps: 0, Cursor: "local"})
	if restarts != 0 {
		t.Fatalf("FPS upgrade triggered capture restart (%d)", restarts)
	}
	if s.vs.FPS != 120 {
		t.Fatalf("expected live FPS upgrade to 120, got %d", s.vs.FPS)
	}
	if s.vs.Kbps <= 20000 || s.vs.Kbps > 60000 {
		t.Fatalf("expected 60->120 FPS upgrade to unlock bitrate cleanly within (20000..60000], got %d", s.vs.Kbps)
	}
}

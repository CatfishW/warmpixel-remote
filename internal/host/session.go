package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"log"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"

	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/CatfishW/warmpixel-remote/internal/opus"
	"github.com/CatfishW/warmpixel-remote/internal/pake"
	"github.com/CatfishW/warmpixel-remote/internal/relay"
	"github.com/CatfishW/warmpixel-remote/internal/runtimecore"
)

const (
	extPlayoutDelay = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"
	extAbsCapture   = "http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time"
	rtpMTU          = 1180 // fits TURN + IPv6 + SRTP overhead in a 1280-byte path
)

// Data channel ids (negotiated out of band — no DCEP round trip).
const (
	dcCtl  = 0 // reliable, ordered: JSON control messages
	dcIn   = 1 // unordered, no retransmit: pointer motion / wheel
	dcKey  = 2 // reliable, ordered: buttons, keys, text
	dcFile = 3 // reliable, ordered: file transfer chunks
	dcTerm = 4 // reliable, ordered: terminal bytes
	dcCur  = 5 // unordered, no retransmit: host cursor position
)

type videoState struct {
	Motion   bool   `json:"motion,omitempty"`
	Detail   bool   `json:"detail,omitempty"`
	MatchRes bool   `json:"matchRes,omitempty"`
	AspectW  int    `json:"aspectW,omitempty"`
	AspectH  int    `json:"aspectH,omitempty"`
	Display  uint32 `json:"display"`
	W        int    `json:"w"`
	H        int    `json:"h"`
	FPS      int    `json:"fps"`
	MaxKbps  int    `json:"maxKbps"`
	Kbps     int    `json:"kbps"`
	Codec    string `json:"codec"`
	Cursor   string `json:"cursor"` // "local" (client draws it) | "embed"
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

var (
	hostOSFn              = hostOS
	displaysFn            = native.Displays
	matchDisplayModeFn    = native.MatchDisplayMode
	restoreDisplayModesFn = native.RestoreDisplayModes
	releaseAllFn          = native.ReleaseAll
	startVideoFn          = (*Session).startVideo
	openVideoFn           = native.StartVideo
	stopVideoFn           = func(v *native.Video) { v.Stop() }
	setBitrateFn          = func(v *native.Video, kbps int) { v.SetBitrate(kbps) }
	refineVideoFn         = func(v *native.Video) { v.Refine() }
)

type Session struct {
	relayName     string
	relayFallback bool
	a             *Agent
	id            string
	ctl           string
	name          string
	os            string
	ip            string
	kind          string
	isk           []byte
	caps          caps
	ctlY          []byte

	api    *webrtc.API
	pc     *webrtc.PeerConnection
	vtrack *webrtc.TrackLocalStaticRTP
	vsend  *webrtc.RTPSender
	atrack *webrtc.TrackLocalStaticSample
	dc     map[uint16]*webrtc.DataChannel
	mime   string
	codec  int

	bweCh         chan cc.BandwidthEstimator
	bwe           cc.BandwidthEstimator
	natPunch      *natPuncher
	mappedExtIP   string
	mappedExtPort int
	releaseMux    func()

	mu               sync.Mutex
	mediaMu          sync.Mutex
	startMu          sync.Mutex
	video            *native.Video
	vs               videoState
	displays         []native.Display
	displayMatched   bool // true only when MatchDisplayMode actually switched a Windows display mode
	payloader        rtp.Payloader
	seq              uint16
	lastVideoTS      uint32
	hasVideoTS       bool
	pdID             uint8
	actID            uint8
	lastKey          time.Time
	lastRecovery     time.Time
	recoveryPending  atomic.Bool
	awaitingKey      atomic.Bool
	lastSourceChange atomic.Int64
	detailRateUntil  atomic.Int64
	repairSequence   atomic.Uint64
	encoderFrames    atomic.Uint64
	remoteSet        bool
	pendICE          []webrtc.ICECandidateInit
	codecFallbackErr string

	connected atomic.Bool
	// congestion signals: measured send rate (statsLoop) and receiver-reported loss
	sentKbps       atomic.Int64
	lastSentFPS    atomic.Int64
	lastQueueDrops atomic.Int64
	pathRTT        atomic.Int64
	iceRTTAt       atomic.Int64
	minRTT         atomic.Int64
	minRTTAt       atomic.Int64
	queueDelay     atomic.Int64
	lanPath        atomic.Bool
	relayedPath    atomic.Bool
	slowPath       atomic.Bool
	motion         runtimecore.Motion // under mu, separate from the user's requested FPS
	pathMu         sync.Mutex
	selectedPair   string
	iceResponses   uint64
	lastFeedbackAt atomic.Int64
	brokenKbps     atomic.Int64
	brokenAt       atomic.Int64
	lastCutAt      atomic.Int64
	lastTrimAt     atomic.Int64
	lastRampAt     atomic.Int64
	lossPermille   atomic.Int64
	lossAt         atomic.Int64
	closed         atomic.Bool
	done           chan struct{}

	audio   *native.Audio
	opusEnc *opus.Encoder
	pcm     []float32
	cursor  *native.Cursor

	term  *terminal
	files *fileManager

	clipSeq  atomic.Int64
	privacy  atomic.Bool
	blocking atomic.Bool

	// stats (reset each second)
	inputActive  atomic.Bool
	stFrames     atomic.Int64
	stQueueDrops atomic.Int64
	stSubmitUs   atomic.Int64
	frameQueue   *videoQueue
	stBytes      atomic.Int64
	stEncUs      atomic.Int64
	stCapUs      atomic.Int64
	started      time.Time
}

func newSession(a *Agent, k *knock, kind string, isk []byte) (*Session, error) {
	s := &Session{a: a, id: k.sid, ctl: k.from, name: k.name, os: k.os, ip: k.ip, kind: kind, isk: isk, caps: k.caps,
		ctlY: k.ctlY[kind], dc: map[uint16]*webrtc.DataChannel{}, done: make(chan struct{}), bweCh: make(chan cc.BandwidthEstimator, 1),
		natPunch: newNATPuncher(), started: time.Now()}
	s.files = newFileManager(s)
	s.displays = displaysFn()
	if len(s.displays) == 0 {
		return nil, errors.New("no displays")
	}
	if !s.caps.View && s.caps.MatchRes && hostOSFn() == "windows" {
		mw, mh := s.caps.AspectW, s.caps.AspectH
		if mw <= 0 || mh <= 0 {
			mw, mh = s.caps.W, s.caps.H
		}
		if mw > 0 && mh > 0 && matchDisplayModeFn(s.primary().ID, mw, mh) {
			s.displayMatched = true
			if ds := displaysFn(); len(ds) > 0 {
				s.displays = ds
			}
		}
	}
	s.pickCodec()
	s.vs = s.initialVideo()
	return s, nil
}

// pickCodec chooses the best codec both sides support in hardware.
func (s *Session) pickCodec() {
	has := map[string]bool{}
	for _, c := range s.caps.Codecs {
		has[strings.ToUpper(c)] = true
	}
	switch {
	case has["H265"] && native.CodecSupported(native.CodecHEVC):
		s.mime, s.codec = webrtc.MimeTypeH265, native.CodecHEVC
	case has["AV1"] && native.CodecSupported(native.CodecAV1):
		s.mime, s.codec = webrtc.MimeTypeAV1, native.CodecAV1
	default:
		s.mime, s.codec = webrtc.MimeTypeH264, native.CodecH264
	}
}

func (s *Session) primary() native.Display {
	for _, d := range s.displays {
		if d.Primary {
			return d
		}
	}
	return s.displays[0]
}

func (s *Session) display(id uint32) native.Display {
	for _, d := range s.displays {
		if d.ID == id {
			return d
		}
	}
	return s.primary()
}

// fitVideo sizes the stream to the viewer's viewport (never above native) and
// keeps the encoder inside its measured low-latency envelope.
func fitVideo(d native.Display, wantW, wantH, fps int) (int, int) {
	pw, ph := d.PW, d.PH
	if pw == 0 {
		pw, ph = d.W, d.H
	}
	return runtimecore.VideoSize(pw, ph, wantW, wantH, fps)
}

// Choose dimensions before cadence in clarity mode. A 4K/240 Hz request
// becomes 4K/120, rather than silently scaling to ~2.7K and resizing again
// on every network-driven FPS transition.
func videoEnvelope(d native.Display, wantW, wantH, fps int, motion bool) (int, int, int) {
	if hostOSFn() == "android" {
		fps = min(120, fps)
	}
	if !motion {
		w, h := fitVideo(d, wantW, wantH, fps)
		return w, h, fps
	}
	w, h := fitVideo(d, wantW, wantH, min(fps, 60))
	return w, h, min(fps, 3840*2160*120/(w*h))
}

func normalizeRefreshCap(hz int) int {
	switch hz {
	case 59, 119, 143, 164, 239:
		return hz + 1
	default:
		return hz
	}
}

func autoKbps(w, h, fps int) int {
	return autoKbpsForCodec(w, h, fps, native.CodecH264)
}

func autoKbpsForCodec(w, h, fps, codec int) int {
	if w <= 0 || h <= 0 {
		return 10000
	}
	if fps <= 0 {
		fps = 60
	}
	// Inter-frame bitrate scales sub-linearly above 60 FPS (~fps^0.6) because
	// shorter frame intervals reduce motion deltas between consecutive P-frames.
	effFPS := float64(fps)
	if fps > 60 {
		effFPS = 60.0 * math.Pow(float64(fps)/60.0, 0.6)
	}
	// H.265 / AV1 keep desktop text and high-FPS motion crisp at lower bitrate
	// than H.264, avoiding excessive UDP bursts on Wi-Fi/TURN paths.
	bpp := 0.14
	maxAuto := 120000
	if codec == native.CodecHEVC || codec == native.CodecAV1 {
		bpp = 0.115
		maxAuto = 80000
	}
	k := int(float64(w*h) * effFPS * bpp / 1000)
	if k < 10000 {
		k = 10000
	}
	if k > maxAuto {
		k = maxAuto
	}
	return k
}

// effectiveMaxKbps keeps automatic bitrate targets on TURN relays within a
// visually-lossless envelope (60 Mbps HEVC/AV1, 75 Mbps H.264) so sudden motion
// bursts cannot overflow relay/Wi-Fi UDP sockets, while LAN/direct P2P keep the full cap.
func (s *Session) effectiveMaxKbps(maxKbps int) int {
	if maxKbps <= 0 {
		return 0
	}
	if s.relayedPath.Load() && !s.lanPath.Load() {
		relayCeil := 75000
		if s.codec == native.CodecHEVC || s.codec == native.CodecAV1 {
			relayCeil = 60000
		}
		if maxKbps > relayCeil {
			return relayCeil
		}
	}
	return maxKbps
}

func (s *Session) initialVideo() videoState {
	d := s.primary()
	fps := min(s.caps.FPS, 240)
	if fps <= 0 {
		fps = 60
	}
	if capHz := normalizeRefreshCap(d.Refresh); capHz > 0 && fps > capHz {
		fps = capHz
	}
	if m := s.a.Cfg.Get().MaxFPS; m > 0 && fps > m {
		fps = m
	}
	w, h, fps := videoEnvelope(d, s.caps.W, s.caps.H, fps, s.caps.Motion)
	maxKbps := min(s.caps.Kbps, 500000)
	if maxKbps <= 0 {
		maxKbps = autoKbpsForCodec(w, h, fps, s.codec)
	}
	cursor := "local"
	if s.caps.View {
		cursor = "embed"
	}
	initKbps := min(60000, max(25000, maxKbps*60/100))
	if s.caps.Touch {
		initKbps = min(30000, max(16000, maxKbps*50/100))
	}
	return videoState{
		Motion:   s.caps.Motion,
		Detail:   s.caps.Detail,
		MatchRes: s.caps.MatchRes && !s.caps.View && hostOSFn() == "windows",
		AspectW:  s.caps.AspectW,
		AspectH:  s.caps.AspectH,
		Display:  d.ID,
		W:        w,
		H:        h,
		FPS:      fps,
		MaxKbps:  maxKbps,
		Kbps:     min(maxKbps, initKbps),
		Cursor:   cursor,
	}
}

func (s *Session) buildAPI() error {
	m := &webrtc.MediaEngine{}
	fb := []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}, {Type: "ccm", Parameter: "fir"}, {Type: "transport-cc"}}
	var vc []webrtc.RTPCodecParameters
	switch s.mime {
	case webrtc.MimeTypeH265:
		vc = append(vc, webrtc.RTPCodecParameters{PayloadType: 49, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH265, ClockRate: 90000,
			SDPFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST", RTCPFeedback: fb}})
	case webrtc.MimeTypeAV1:
		vc = append(vc, webrtc.RTPCodecParameters{PayloadType: 45, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeAV1, ClockRate: 90000,
			SDPFmtpLine: "level-idx=13;profile=0;tier=0", RTCPFeedback: fb}})
	default:
		// Offer High L6.0 (64003c, 4K@120), High L5.2 (640034, Chrome/Safari/iOS/Android),
		// Constrained High (640c34), Main (4d0034), Constrained Baseline (42e01f),
		// and Baseline (42001f) so decoders negotiate High+CABAC cleanly.
		vc = append(vc,
			webrtc.RTPCodecParameters{PayloadType: 102, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64003c", RTCPFeedback: fb}},
			webrtc.RTPCodecParameters{PayloadType: 103, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034", RTCPFeedback: fb}},
			webrtc.RTPCodecParameters{PayloadType: 104, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c34", RTCPFeedback: fb}},
			webrtc.RTPCodecParameters{PayloadType: 106, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d0034", RTCPFeedback: fb}},
			webrtc.RTPCodecParameters{PayloadType: 108, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", RTCPFeedback: fb}},
			webrtc.RTPCodecParameters{PayloadType: 110, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
				SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f", RTCPFeedback: fb}})
	}
	for _, c := range vc {
		if err := m.RegisterCodec(c, webrtc.RTPCodecTypeVideo); err != nil {
			return err
		}
	}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{PayloadType: 111, RTPCodecCapability: webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1"}}, webrtc.RTPCodecTypeAudio); err != nil {
		return err
	}
	for _, u := range []string{extPlayoutDelay, extAbsCapture} {
		if err := m.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: u}, webrtc.RTPCodecTypeVideo); err != nil {
			return err
		}
	}
	ir := &interceptor.Registry{}
	responder, err := nack.NewResponderInterceptor(nack.ResponderSize(runtimecore.HistoryPackets(max(s.vs.MaxKbps, 60000))))
	if err != nil {
		return err
	}
	ir.Add(responder)
	if err := webrtc.ConfigureRTCPReports(ir); err != nil {
		return err
	}
	vs := s.vs
	initBps := max(800_000, vs.Kbps*1000)
	gccMaxBps := max(250_000_000, max(vs.MaxKbps*1000, initBps))
	ccf, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		return gcc.NewSendSideBWE(
			gcc.SendSideBWEInitialBitrate(initBps),
			gcc.SendSideBWEMinBitrate(min(800_000, initBps)),
			gcc.SendSideBWEMaxBitrate(gccMaxBps),
			gcc.SendSideBWEPacer(gcc.NewNoOpPacer()),
		)
	})
	if err != nil {
		return err
	}
	ccf.OnNewPeerConnection(func(_ string, e cc.BandwidthEstimator) {
		select {
		case s.bweCh <- e:
		default:
		}
	})
	ir.Add(ccf)
	// Order matters: the congestion controller must be registered before the
	// transport-cc header-extension interceptor that stamps sequence numbers.
	if err := webrtc.ConfigureTWCCHeaderExtensionSender(m, ir); err != nil {
		return err
	}

	se := webrtc.SettingEngine{}
	se.SetICETimeouts(6*time.Second, 20*time.Second, 1*time.Second)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6, webrtc.NetworkTypeTCP4})
	se.SetInterfaceFilter(func(name string) bool { return !isVirtualInterface(name) })
	se.SetIPFilter(isUsableCandidateIP)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeQueryOnly)
	se.SetICEUseCandidateCheckPriority(true)
	se.SetICEMaxBindingRequests(12)
	_ = se.SetICERenomination(webrtc.WithRenominationInterval(time.Second))
	if s.a != nil {
		// Only bind the persistent UDPMux when UPnP / NAT-PMP actually mapped an
		// external endpoint; otherwise use Pion's standard ephemeral UDP sockets
		// so host/srflx stay aligned and Windows hosts without fixed-port inbound
		// firewall rules can still punch Cone NAT cleanly.
		if mux, extIP, extPort, release := s.a.nat.acquireMapped(context.Background()); mux != nil {
			s.mu.Lock()
			if s.closed.Load() {
				s.mu.Unlock()
				release()
				return errors.New("session closed")
			}
			var oldRel func()
			if s.releaseMux != nil {
				oldRel = s.releaseMux
				s.releaseMux = nil
			}
			s.mappedExtIP = extIP
			s.mappedExtPort = extPort
			s.releaseMux = release
			s.mu.Unlock()
			if oldRel != nil {
				oldRel()
			}
			se.SetICEUDPMux(mux)
		}
	}

	// Give LAN host / prflx / WAN srflx & Symmetric-NAT hole-punching real time
	// to succeed before settling on TURN relay. Host pairs nominate immediately (0 ms).
	se.SetHostAcceptanceMinWait(0)
	se.SetPrflxAcceptanceMinWait(0)
	se.SetSrflxAcceptanceMinWait(0)
	se.SetRelayAcceptanceMinWait(900 * time.Millisecond)
	se.SetDTLSRetransmissionInterval(120 * time.Millisecond)
	se.SetSRTPProtectionProfiles(dtls.SRTP_AEAD_AES_128_GCM, dtls.SRTP_AES128_CM_HMAC_SHA1_80)
	se.EnableSCTPZeroChecksum(true)
	se.SetSCTPMaxReceiveBufferSize(4 << 20)
	s.api = webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(ir), webrtc.WithSettingEngine(se))
	return nil
}

func (s *Session) start() error {
	if err := s.buildAPI(); err != nil {
		return err
	}
	cfg, err := s.a.RelaySettings.Read()
	if err != nil {
		return errors.New("本机中继设置读取失败")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 9*time.Second)
	defer cancel()
	route, err := relay.Resolve(ctx, cfg, s.a.ICEServers())
	if err != nil {
		return err
	}
	if s.closed.Load() {
		return errors.New("session closed")
	}
	if route.Name == "" && !s.caps.AllRegions {
		// Don't serialize a cold TURN probe (up to 1.8s) ahead of the SDP
		// offer. Cached results return immediately. A cache miss can use
		// the full registry and refresh the ranking for the next session.
		if s.caps.RelayID != "" {
			s.a.mu.Lock()
			registry := s.a.relays
			s.a.mu.Unlock()
			route.Servers = relay.Region(route.Servers, registry, s.caps.RelayID)
		} else if s.caps.FreshRoute || route.Policy == webrtc.ICETransportPolicyRelay {
			route.Servers = s.a.systemRoutes.Select(ctx, route.Servers, s.caps.FreshRoute)
		} else {
			route.Servers = s.a.systemRoutes.ForConnect(route.Servers)
		}
	}
	if route.Policy != webrtc.ICETransportPolicyRelay {
		// Append fast global/CN anycast STUN servers so Symmetric NAT port strides
		// and IPv6 endpoints are always discovered even when only 1 relay is nearby.
		route.Servers = append(append([]webrtc.ICEServer(nil), route.Servers...),
			webrtc.ICEServer{URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.miwifi.com:3478"}})
	}
	s.relayName, s.relayFallback = route.Name, route.UsedFallback
	pc, err := s.api.NewPeerConnection(webrtc.Configuration{ICEServers: route.Servers, ICETransportPolicy: route.Policy, BundlePolicy: webrtc.BundlePolicyMaxBundle})
	if err != nil {
		return err
	}
	if e := <-s.bweCh; e != nil {
		s.bwe = e
		e.OnTargetBitrateChange(s.onBWE)
	}

	tunnel := s.noMedia()
	if !tunnel {
		// Leave SDPFmtpLine empty so Pion binds to whichever profile the peer negotiated.
		s.vtrack, err = webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: s.mime, ClockRate: 90000}, "video", "wpr")
		if err != nil {
			pc.Close()
			return err
		}
		if s.vsend, err = pc.AddTrack(s.vtrack); err != nil {
			pc.Close()
			return err
		}
		switch s.codec {
		case native.CodecHEVC:
			s.payloader = &codecs.H265Payloader{}
		case native.CodecAV1:
			s.payloader = &codecs.AV1Payloader{}
		default:
			s.payloader = &codecs.H264Payloader{}
		}
	}
	if s.a.Cfg.Get().AllowAudio && !tunnel && hostOS() != "android" {
		s.atrack, err = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "wpr")
		if err == nil {
			if snd, err := pc.AddTrack(s.atrack); err == nil {
				go drainRTCP(snd)
			}
		}
	}
	if !tunnel {
		s.frameQueue = newVideoQueue()
		go s.sendVideoLoop()
		go s.readVideoRTCP()
	}
	pc.OnDataChannel(s.onDataChannel)

	t, f := true, false
	zero := uint16(0)
	mk := func(label string, id uint16, ordered bool, rel bool) {
		init := &webrtc.DataChannelInit{Negotiated: &t, ID: &id, Ordered: &ordered}
		if !ordered && !rel {
			init.Ordered = &f
			init.MaxRetransmits = &zero
		}
		dc, err := pc.CreateDataChannel(label, init)
		if err != nil {
			log.Printf("datachannel %s: %v", label, err)
			return
		}
		s.dc[id] = dc
	}
	mk("ctl", dcCtl, true, true)
	mk("in", dcIn, false, false)
	mk("key", dcKey, true, true)
	mk("file", dcFile, true, true)
	mk("term", dcTerm, true, true)
	mk("cur", dcCur, false, false)
	s.wireChannels()

	s.mu.Lock()
	if s.closed.Load() {
		s.mu.Unlock()
		pc.Close()
		return errors.New("session closed")
	}
	s.pc = pc
	s.mu.Unlock()

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		ci := c.ToJSON()
		b, _ := json.Marshal(ci)
		s.a.sendTo(s.ctl, body{K: "ice", S: s.id, C: b})
	})
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		log.Printf("session %s: %s", shortID(s.id), st)
		switch st {
		case webrtc.PeerConnectionStateConnected:
			if !s.connected.Swap(true) && !s.noMedia() {
				if t := pc.SCTP(); t != nil && t.Transport() != nil && t.Transport().ICETransport() != nil {
					ice := t.Transport().ICETransport()
					if ps, ok := ice.GetSelectedCandidatePairStats(); ok {
						pair, _ := ice.GetSelectedCandidatePair()
						hasPair := pair != nil && pair.Local != nil && pair.Remote != nil
						relayed := hasPair && (pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay)
						lan := hasPair && !relayed &&
							(pair.Local.Typ == webrtc.ICECandidateTypeHost || pair.Local.Typ == webrtc.ICECandidateTypePrflx) &&
							(pair.Remote.Typ == webrtc.ICECandidateTypeHost || pair.Remote.Typ == webrtc.ICECandidateTypePrflx) &&
							isPrivateIP(pair.Local.Address) && isPrivateIP(pair.Remote.Address)
						s.lanPath.Store(lan)
						s.relayedPath.Store(relayed)
						s.observeSelectedPair(ps, relayed)
						if hasPair {
							log.Printf("session %s: selected %s(%s:%d) <-> %s(%s:%d) rtt=%.1fms lan=%v relayed=%v",
								shortID(s.id), pair.Local.Typ, pair.Local.Address, pair.Local.Port,
								pair.Remote.Typ, pair.Remote.Address, pair.Remote.Port, ps.CurrentRoundTripTime*1000, lan, relayed)
						}
					}
				}
				// Request an immediate fresh IDR synchronized with the encoder's current DPB
				// (replaying a pre-connect warmup IDR breaks the P-frame reference chain).
				s.requestKeyframe(true)
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			s.Close("connection " + st.String())
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return err
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		return err
	}
	fp := pake.Fingerprint(offer.SDP)
	if fp == "" {
		return errors.New("no DTLS fingerprint in offer")
	}
	s.a.sendTo(s.ctl, body{K: "offer", S: s.id, SDP: offer.SDP, MAC: b64(pake.Bind(s.isk, "host", fp))})
	// If this session leased a UPnP / NAT-PMP mapped persistent UDP port, advertise
	// it immediately so controllers even behind 5G Symmetric NAT can connect direct P2P.
	s.mu.Lock()
	extIP, extPort := s.mappedExtIP, s.mappedExtPort
	s.mu.Unlock()
	if extIP != "" && extPort > 0 && route.Policy != webrtc.ICETransportPolicyRelay {
		if raw := buildMappedCandidate(extIP, extPort, "0"); len(raw) > 0 {
			s.a.sendTo(s.ctl, body{K: "ice", S: s.id, C: raw})
		}
	}
	// Warm capture + encoder while ICE/DTLS run, so the first frame is ready on connect.
	go func() {
		if tunnel {
			return
		}
		if err := s.startVideo(); err != nil {
			log.Printf("session %s: %v", shortID(s.id), err)
			if s.codec != native.CodecH264 {
				s.mu.Lock()
				s.codecFallbackErr = err.Error()
				s.mu.Unlock()
				s.sendCtl(map[string]any{"t": "codec-fallback", "from": strings.TrimPrefix(s.mime, "video/"), "to": "H264", "reason": err.Error()})
				return
			}
			s.captureDied(nil, err.Error())
		}
	}()
	go s.statsLoop()
	if !tunnel {
		go s.sharpenLoop()
	}
	return nil
}

func drainRTCP(snd *webrtc.RTPSender) {
	buf := make([]byte, 1500)
	for {
		if _, _, err := snd.Read(buf); err != nil {
			return
		}
	}
}

func (s *Session) onAnswer(sdp, mac string) {
	s.mu.Lock()
	pc, vsend := s.pc, s.vsend
	s.mu.Unlock()
	if pc == nil || s.closed.Load() {
		return
	}
	fp := pake.Fingerprint(sdp)
	m, _ := base64.StdEncoding.DecodeString(mac)
	if fp == "" || !pake.Equal(m, pake.Bind(s.isk, "ctl", fp)) {
		log.Printf("session %s: answer fingerprint MAC mismatch — possible MITM, closing", shortID(s.id))
		s.Close("fingerprint mismatch")
		return
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		log.Printf("session %s: set answer: %v", shortID(s.id), err)
		s.Close("bad answer")
		return
	}
	if vsend == nil { // tunnel-only session: no media
		s.mu.Lock()
		s.remoteSet = true
		pend := s.pendICE
		s.pendICE = nil
		s.mu.Unlock()
		for _, c := range pend {
			s.addRemoteICE(c)
		}
		return
	}
	s.mu.Lock()
	for _, e := range vsend.GetParameters().HeaderExtensions {
		switch e.URI {
		case extPlayoutDelay:
			s.pdID = uint8(e.ID)
		case extAbsCapture:
			s.actID = uint8(e.ID)
		}
	}
	s.remoteSet = true
	pend := s.pendICE
	s.pendICE = nil
	s.mu.Unlock()
	for _, c := range pend {
		s.addRemoteICE(c)
	}
	// If only a single srflx port arrived and direct P2P hasn't connected in 300ms,
	// send a tight sequential-port hole-punch fan for Symmetric NAT / CGNAT peers.
	go func() {
		select {
		case <-s.done:
			return
		case <-time.After(300 * time.Millisecond):
		}
		s.mu.Lock()
		curPC := s.pc
		s.mu.Unlock()
		if s.connected.Load() || s.closed.Load() || curPC == nil || s.natPunch == nil {
			return
		}
		for _, pred := range s.natPunch.delayedFan() {
			_ = curPC.AddICECandidate(pred)
		}
	}()
}

func (s *Session) addRemoteICE(c webrtc.ICECandidateInit) {
	s.mu.Lock()
	pc := s.pc
	s.mu.Unlock()
	if pc == nil {
		return
	}
	_ = pc.AddICECandidate(c)
	if s.natPunch != nil {
		for _, pred := range s.natPunch.observe(c) {
			_ = pc.AddICECandidate(pred)
		}
	}
}

func (s *Session) onICE(raw json.RawMessage) {
	var c webrtc.ICECandidateInit
	if json.Unmarshal(raw, &c) != nil {
		return
	}
	s.mu.Lock()
	if !s.remoteSet {
		if len(s.pendICE) < 128 && len(c.Candidate) <= 4096 {
			s.pendICE = append(s.pendICE, c)
		}
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.addRemoteICE(c)
}

func (s *Session) signalLost() {
	s.mu.Lock()
	pc := s.pc
	s.mu.Unlock()
	if pc == nil || pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
		s.Close("controller disconnected")
	}
}

// ---------------------------------------------------------------- video

func (s *Session) startVideo() error {
	s.startMu.Lock() // capture restarts are serialized (warm-up vs. client resize)
	defer s.startMu.Unlock()
	if s.closed.Load() {
		return nil
	}
	s.mu.Lock()
	vs := s.vs
	vs.FPS = s.motion.FPS(vs.FPS)
	old := s.video
	s.video = nil
	s.mu.Unlock()
	if old != nil {
		stopVideoFn(old)
		if s.frameQueue != nil {
			s.frameQueue.reset()
		}
	}
	// Re-check closed after stopping the previous capture (which may block while
	// tearing down a hardware encoder) so Close() never races into a zombie stream.
	if s.closed.Load() {
		return nil
	}
	log.Printf("session %s: capture start %dx%d@%d %s", shortID(s.id), vs.W, vs.H, vs.FPS, s.mime)
	v, err := openVideoFn(native.VideoConfig{
		DisplayID: vs.Display, Width: vs.W, Height: vs.H, FPS: vs.FPS, BitrateKbps: vs.Kbps,
		Codec: s.codec, ShowCursor: vs.Cursor == "embed",
		CanEncode: func() bool { return s.frameQueue.canEncode(s.slowPath.Load()) },
	}, s.onFrame)
	if err != nil {
		return fmt.Errorf("capture: %w", err)
	}
	if s.closed.Load() {
		stopVideoFn(v)
		return nil
	}
	log.Printf("session %s: capture running", shortID(s.id))
	s.mu.Lock()
	s.video = v
	s.vs.Codec = strings.TrimPrefix(s.mime, "video/")
	s.mu.Unlock()
	v.SetStopHandler(func(reason string) { s.captureDied(v, reason) })
	// If the peer connected while capture was still starting, the keyframe request
	// made on connect found no encoder — ask again now (static screens send nothing otherwise).
	if s.connected.Load() {
		v.Keyframe()
	}
	s.sendVState()
	return nil
}

// A settled desktop may spend more bits on a few static refinement frames so
// text edges converge to full crispness across all presets. The RTP pacer keeps
// using s.vs.Kbps; this temporary encoder-only hint never mutates ABR state.
func (s *Session) stillBudget(v *native.Video, vs videoState) {
	if s.slowPath.Load() || s.recentLoss() >= 20 || s.queueDelay.Load() >= 25 {
		return
	}
	effMax := s.effectiveMaxKbps(vs.MaxKbps)
	var target int
	if vs.Detail {
		target = min(effMax, max(vs.Kbps, min(48000, max(24000, vs.W*vs.H/120))))
	} else {
		ceil := effMax
		if s.lanPath.Load() {
			// Static P-frames carry very few bytes; a brief encoder-only headroom
			// hint coaxes CBR/VBR encoders to drop QP on settled text.
			ceil = min(150000, max(vs.MaxKbps, vs.Kbps*130/100))
		}
		target = min(ceil, max(vs.Kbps*140/100, min(60000, vs.W*vs.H/140)))
	}
	if target <= vs.Kbps {
		return
	}
	s.detailRateUntil.Store(time.Now().Add(650 * time.Millisecond).UnixNano())
	setBitrateFn(v, target)
}

// refineSettled issues a single clean refinement pass on a settled desktop.
// On Windows, native wpr_video_refresh already handles refinement internally, so
// avoiding a simultaneous SetBitrate(stillBudget) prevents double-boosting and
// back-to-back hardware encoder reconfigurations.
func (s *Session) refineSettled(v *native.Video, vs videoState) {
	if vs.Detail && hostOSFn() != "windows" && s.detailRateUntil.Load() == 0 {
		s.stillBudget(v, vs)
	}
	refineVideoFn(v)
}

func (s *Session) requestKeyframe(force bool) {
	s.mu.Lock()
	v, vs := s.video, s.vs
	gap := 200 * time.Millisecond
	if s.slowPath.Load() {
		gap = max(gap, min(2*time.Second, time.Duration(s.pathRTT.Load()*2)*time.Millisecond))
	}
	if !force && time.Since(s.lastKey) < gap {
		s.mu.Unlock()
		return
	}
	s.lastKey = time.Now()
	s.mu.Unlock()
	if v != nil {
		if hostOSFn() != "windows" {
			if changed := s.lastSourceChange.Load(); changed != 0 && time.Since(time.Unix(0, changed)) > 350*time.Millisecond {
				s.stillBudget(v, vs)
			}
		}
		s.awaitingKey.Store(true)
		v.Keyframe()
	}
}

// If even a forced refresh produces no encoded output, restart that capture
// generation once. A slow socket or a quiet-but-healthy encoder requires no reset.
func (s *Session) recoverVideo(manual bool) {
	if s.noMedia() || !s.connected.Load() || s.closed.Load() || !s.recoveryPending.CompareAndSwap(false, true) {
		return
	}
	s.mu.Lock()
	v := s.video
	s.mu.Unlock()
	before := s.encoderFrames.Load()
	s.requestKeyframe(false)
	go func() {
		defer s.recoveryPending.Store(false)
		select {
		case <-s.done:
			return
		case <-time.After(2 * time.Second):
		}
		if (!manual && s.encoderFrames.Load() != before) || s.closed.Load() {
			return
		}
		s.mu.Lock()
		retry := s.video == v && time.Since(s.lastRecovery) >= 25*time.Second
		if retry {
			s.lastRecovery = time.Now()
		}
		s.mu.Unlock()
		if retry {
			if err := s.startVideo(); err != nil {
				s.sendCtl(map[string]any{"t": "notice", "text": "画面采集暂未恢复，请检查被控端显示器状态"})
				return
			}
			s.requestKeyframe(false)
		}
	}()
}

func (s *Session) readVideoRTCP() {
	for {
		pkts, _, err := s.vsend.ReadRTCP()
		if err != nil {
			return
		}
		for _, p := range pkts {
			switch rr := p.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				s.requestKeyframe(false)
			case *rtcp.ReceiverReport:
				for _, rep := range rr.Reports {
					// fraction lost since the last report, in 1/256 units
					s.lossPermille.Store(int64(rep.FractionLost) * 1000 / 256)
					s.lossAt.Store(time.Now().UnixNano())
				}
			}
		}
	}
}

// recentLoss is the receiver-reported loss (per mille) if reported in the last 3 s.
func (s *Session) recentLoss() int64 {
	if time.Since(time.Unix(0, s.lossAt.Load())) > 3*time.Second {
		return 0
	}
	return s.lossPermille.Load()
}

// The selected-pair stats expose the cumulative response count. Re-reading
// an old RTT is not a fresh probe, and a new pair needs its own delay floor.
func (s *Session) observeSelectedPair(ps webrtc.ICECandidatePairStats, relayed bool) {
	s.pathMu.Lock()
	defer s.pathMu.Unlock()
	if ps.ID != s.selectedPair {
		s.selectedPair, s.iceResponses = ps.ID, 0
		s.minRTT.Store(0)
		s.pathRTT.Store(0)
		s.queueDelay.Store(0)
		s.iceRTTAt.Store(0)
		s.slowPath.Store(false)
		s.brokenAt.Store(0)
		s.lastCutAt.Store(0)
		s.lastTrimAt.Store(0)
		s.lastFeedbackAt.Store(0)
	}
	if ps.CurrentRoundTripTime <= 0 || (ps.ResponsesReceived > 0 && ps.ResponsesReceived == s.iceResponses) {
		return
	}
	s.iceResponses = ps.ResponsesReceived
	s.observePathFromICE(max(1, int(ps.CurrentRoundTripTime*1000+0.5)), relayed)
}

func (s *Session) observePathFromICE(rtt int, relayed bool) {
	if rtt > 0 && rtt <= 5000 {
		s.iceRTTAt.Store(time.Now().UnixNano())
	}
	s.observePath(rtt, relayed)
}

func (s *Session) observeClientDelivery(rtt int, relayed bool) {
	s.pathMu.Lock()
	defer s.pathMu.Unlock()
	// When host-side Pion ICE CurrentRoundTripTime is fresh, ignore client delivery
	// RTT so JS/WebGL/SCTP main-thread stalls never pollute minRTT / queueDelay.
	if iceAt := s.iceRTTAt.Load(); iceAt > 0 && time.Since(time.Unix(0, iceAt)) < 5*time.Second {
		return
	}
	s.observePath(rtt, relayed)
}

func (s *Session) observePath(rtt int, relayed bool) {
	if rtt <= 0 || rtt > 5000 {
		return
	}
	now := time.Now().UnixNano()
	s.lastFeedbackAt.Store(now)
	s.pathRTT.Store(int64(rtt))
	s.relayedPath.Store(relayed)
	if relayed {
		s.lanPath.Store(false)
	}
	// Age out old minima after 30s, but never adopt a growing queue as
	// the new baseline while video is flowing on the same candidate pair.
	minR := s.minRTT.Load()
	minAt := s.minRTTAt.Load()
	if minR <= 0 || int64(rtt) <= minR || (now-minAt > int64(30*time.Second) && (s.lastSentFPS.Load() < 4 || int64(rtt)-minR < 35)) {
		minR = int64(rtt)
		s.minRTT.Store(minR)
		s.minRTTAt.Store(now)
	}
	qd := max(int64(0), int64(rtt)-minR)
	s.queueDelay.Store(qd)

	// Geographic distance costs propagation time, not throughput. Reserve
	// strict encoder backpressure for actual queuing and heavy loss.
	s.slowPath.Store(qd >= 35 || s.recentLoss() >= 55)
}

func (s *Session) onBWE(bps int) {
	nowNs := time.Now().UnixNano()
	s.mu.Lock()
	cur := s.vs.Kbps
	effMax := s.effectiveMaxKbps(s.vs.MaxKbps)
	target := bps / 1000 * 95 / 100
	loss := s.recentLoss()
	qd := s.queueDelay.Load()
	rtt := s.pathRTT.Load()
	sent := s.sentKbps.Load()
	drops := s.lastQueueDrops.Load()
	cleanFast := !s.slowPath.Load() && loss < 5 && qd < 20 && drops == 0 && (s.lanPath.Load() || rtt > 0)
	// Healthy low-loss / low-jitter floor & ramp aligned with tickBitrateRamp():
	// stale Pion NoOpPacer GCC estimates must NEVER drag bitrate down when the path
	// has <0.5% loss, <20 ms queue delay, and 0 queue drops.
	if cleanFast {
		if target < cur {
			target = cur
		}
		canRamp := nowNs-s.lastRampAt.Load() >= int64(450*time.Millisecond)
		if canRamp && cur < effMax && sent > 0 && (s.lanPath.Load() || rtt <= 80) {
			switch {
			case s.lanPath.Load() && rtt <= 15:
				target = max(target, min(effMax, max(cur*135/100, cur+4000)))
			case rtt <= 35 && (sent*10 >= int64(cur)*2 || cur < 45000):
				target = max(target, min(effMax, max(cur*130/100, cur+3000)))
			case rtt <= 80 && (sent*10 >= int64(cur)*2 || cur < 30000):
				target = max(target, min(effMax, max(cur*125/100, cur+2000)))
			}
		}
	}
	if target > cur {
		if broken := int(s.brokenKbps.Load()); broken > 0 && nowNs-s.brokenAt.Load() < int64(30*time.Second) {
			ceil := max(1200, broken*90/100)
			if cur >= ceil {
				target = cur
			} else if target > ceil {
				target = ceil
			}
		}
	}
	// Limit growth on long paths: stale estimates can be orders of
	// magnitude above uplink capacity. Don't fill an entire RTT of buffers.
	if target > cur && rtt > 80 && !s.lanPath.Load() {
		if nowNs-s.lastRampAt.Load() < int64(time.Second) || qd >= 20 || loss >= 5 || sent*10 < int64(cur)*3 {
			target = cur
		} else {
			target = min(target, max(cur*115/100, cur+1000))
		}
	}
	if target > effMax {
		target = effMax
	}
	// Application-limited guard: a quiet desktop sending far below target is not
	// congested. Keep current bitrate even during mild RTT wobbles (qd < 35 ms),
	// and never collapse when almost idle (<20% of budget) with negligible loss.
	if target < cur && cur <= effMax && loss < 20 && drops == 0 && (!s.slowPath.Load() || s.lastSentFPS.Load() < 4) {
		if (qd < 35 && sent*10 < int64(cur)*5) || sent*10 < int64(cur)*2 {
			s.mu.Unlock()
			return
		}
	}
	// A dozen TWCC callbacks can share one loss/RTT sample. Do not
	// compound a moderate trim on every callback or undo it between them.
	// A genuine queue spike below can still cut immediately.
	if qd < 35 && loss < 55 && (loss >= 5 || qd >= 20 || drops > 0) && cur <= effMax {
		if nowNs-s.lastTrimAt.Load() < int64(time.Second) || target >= cur {
			s.mu.Unlock()
			return
		}
		target = max(target, cur*85/100)
		if (cur-target)*20 >= cur {
			s.lastTrimAt.Store(nowNs)
		}
	}
	// Real congestion pressure (bufferbloat >= 35 ms or severe loss >= 5.5%):
	// Rate-limit congestion cuts to at most once per 1.5 s so high-frequency TWCC
	// callbacks within a single 1 s RTT tick cannot ratchet bitrate down by 0.85^N
	// or overwrite an existing higher brokenKbps downward during the same episode.
	severeCongestion := qd >= 35 || loss >= 55
	if severeCongestion {
		if target > cur {
			target = cur
		}
		lastCut := s.lastCutAt.Load()
		if lastCut > 0 && nowNs-lastCut < int64(1500*time.Millisecond) {
			s.mu.Unlock()
			return
		}
		if qd >= 120 && s.lastSentFPS.Load() >= 4 && sent > 0 {
			// Drain a deep queue even if TWCC is still optimistic or the
			// encoder is undershooting its target.
			target = min(target, int(sent)*80/100, cur*70/100)
		} else if qd >= 35 && sent*10 >= int64(cur)*5 {
			target = min(target, cur*85/100)
		}
		// Bound each cut so a stale GCC estimate cannot collapse the budget.
		if loss >= 55 && sent*10 >= int64(cur)*5 {
			target = min(target, cur*80/100)
		}
		if loss < 20 {
			floorPct := 75
			if qd >= 120 {
				floorPct = 55
			}
			target = max(target, cur*floorPct/100)
		}
		if target < cur {
			s.lastCutAt.Store(nowNs)
			prevBroken := s.brokenKbps.Load()
			prevAt := s.brokenAt.Load()
			if prevBroken <= 0 || nowNs-prevAt >= int64(30*time.Second) || int64(cur) > prevBroken {
				s.brokenKbps.Store(int64(cur))
			}
			s.brokenAt.Store(nowNs)
		}
	}
	floor := 1200
	if loss > 100 { // >10% real loss: allow going lower
		floor = 800
	}
	target = min(effMax, max(floor, target))
	change := target - cur
	if change < 0 {
		change = -change
	}
	if change*20 < cur && cur <= effMax { // ignore <5% wiggles
		s.mu.Unlock()
		return
	}
	if target > cur {
		s.lastRampAt.Store(nowNs)
	}
	s.vs.Kbps = target
	v := s.video
	s.mu.Unlock()
	if v != nil && time.Now().UnixNano() >= s.detailRateUntil.Load() {
		setBitrateFn(v, target)
	}
}

// tickBitrateRamp runs at 1 Hz from statsLoop so healthy LAN/WAN/relay links climb
// smoothly and briskly to vs.MaxKbps even when Pion's NoOpPacer GCC stops firing
// OnTargetBitrateChange (e.g. after quality upgrades, transient blips, or idle frames).
func (s *Session) tickBitrateRamp() {
	if !s.connected.Load() || s.closed.Load() {
		return
	}
	if s.slowPath.Load() {
		// Some GCC implementations only notify on changed estimates.
		// A stalled estimate must not suppress reaction to fresh RTT spikes.
		if s.lastFeedbackAt.Load() > s.lastCutAt.Load() && time.Now().UnixNano()-s.lastFeedbackAt.Load() < int64(2500*time.Millisecond) && s.lastSentFPS.Load() >= 4 {
			s.mu.Lock()
			budget := s.vs.Kbps
			s.mu.Unlock()
			s.onBWE(budget * 1000)
		}
		return
	}
	if s.pathRTT.Load() > 80 && time.Now().UnixNano()-s.lastRampAt.Load() < int64(900*time.Millisecond) {
		return
	}
	loss := s.recentLoss()
	qd := s.queueDelay.Load()
	drops := s.lastQueueDrops.Load()
	if loss >= 5 || qd >= 20 || drops > 0 {
		return
	}
	rtt := s.pathRTT.Load()
	lan := s.lanPath.Load()
	if !lan && rtt <= 0 {
		return
	}
	sent := s.sentKbps.Load()
	nowNs := time.Now().UnixNano()
	s.mu.Lock()
	cur, maxKbps := s.vs.Kbps, s.effectiveMaxKbps(s.vs.MaxKbps)
	if cur >= maxKbps {
		s.mu.Unlock()
		return
	}
	ceil := maxKbps
	if broken := int(s.brokenKbps.Load()); broken > 0 && nowNs-s.brokenAt.Load() < int64(30*time.Second) {
		ceil = min(ceil, max(1200, broken*90/100))
	}
	if cur >= ceil {
		s.mu.Unlock()
		return
	}
	next := cur
	switch {
	case lan && rtt <= 15:
		next = min(ceil, max(cur*140/100, cur+6000))
	case rtt > 0 && rtt <= 35 && (sent*10 >= int64(cur)*2 || cur < 45000):
		next = min(ceil, max(cur*135/100, cur+4000))
	case rtt > 35 && rtt <= 80 && (sent*10 >= int64(cur)*2 || cur < 30000):
		next = min(ceil, max(cur*125/100, cur+2500))
	case rtt > 80 && sent*10 >= int64(cur)*3:
		next = min(ceil, max(cur*115/100, cur+1500))
	}
	if next <= cur {
		s.mu.Unlock()
		return
	}
	s.vs.Kbps = next
	s.lastRampAt.Store(nowNs)
	v := s.video
	s.mu.Unlock()
	if v != nil && time.Now().UnixNano() >= s.detailRateUntil.Load() {
		setBitrateFn(v, next)
	}
}

// reportedBWE returns the effective usable bandwidth reported to the controller.
// On a clean link where Pion's NoOpPacer GCC estimate lags behind our verified
// target bitrate (application-limited or post-ramp), report targetKbps so the
// HUD and adaptive FPS controller see the real headroom.
func (s *Session) reportedBWE(rawBWE, targetKbps int, sentKbps, drops int64) int {
	bwe := rawBWE
	cleanLink := !s.slowPath.Load() && s.recentLoss() < 5 && s.queueDelay.Load() < 20 && drops == 0
	if cleanLink && targetKbps > 0 && bwe < targetKbps &&
		(sentKbps*100 < int64(targetKbps)*65 || s.lanPath.Load() || s.pathRTT.Load() > 0) {
		bwe = targetKbps
	}
	return bwe
}

func encodePlayoutDelay(minMs, maxMs int) [3]byte {
	minU := max(0, min(4095, minMs/10))
	maxU := max(minU, min(4095, maxMs/10))
	return [3]byte{
		byte(minU >> 4),
		byte(((minU & 0x0f) << 4) | (maxU >> 8)),
		byte(maxU & 0xff),
	}
}

func (s *Session) playoutDelayExt() [3]byte {
	loss := s.recentLoss()
	qd := s.queueDelay.Load()
	rtt := s.pathRTT.Load()
	if s.lanPath.Load() && loss < 5 && qd < 12 {
		return encodePlayoutDelay(0, 0)
	}
	if s.slowPath.Load() || loss >= 30 || qd >= 30 {
		return encodePlayoutDelay(0, 60)
	}
	if loss >= 5 || qd >= 15 || rtt > 45 {
		return encodePlayoutDelay(0, 30)
	}
	if rtt > 0 && rtt <= 15 && loss == 0 && qd < 8 {
		return encodePlayoutDelay(0, 0)
	}
	return encodePlayoutDelay(0, 20)
}

var ntpEpochOffset = uint64(2208988800)

func (s *Session) onFrame(data []byte, key bool, capUs int64, encUs int32) {
	if !s.connected.Load() || s.closed.Load() {
		return
	}
	s.encoderFrames.Add(1)
	if key && s.awaitingKey.Swap(false) {
		s.repairSequence.Add(1)
	}
	request, drops := s.frameQueue.offer(data, key, capUs, encUs)
	s.stQueueDrops.Add(int64(drops))
	if request {
		go s.requestKeyframe(false)
	}
}

func (s *Session) sendVideoLoop() {
	var pacer videoPacer
	for {
		select {
		case <-s.done:
			return
		case <-s.frameQueue.ready:
			f := s.frameQueue.take()
			if f != nil {
				if !s.closed.Load() {
					s.sendFrame(f, &pacer)
				}
				s.frameQueue.recycle(f)
			}
		}
	}
}

// nextVideoTimestamp derives a 90 kHz RTP timestamp from the monotonic capture
// clock so variable-frame-rate desktop streams (1-240 FPS) keep exact wall-clock
// spacing while guaranteeing strictly increasing timestamps across access units.
func nextVideoTimestamp(capUs, nowUs int64, lastTS uint32, hasLast bool) (uint32, int64) {
	if capUs <= 0 {
		capUs = nowUs
	}
	ts := uint32(capUs * 9 / 100)
	if hasLast && int32(ts-lastTS) <= 0 {
		ts = lastTS + 1
	}
	return ts, capUs
}

// framePacing selects packet-group pacing so small/medium 60-120 FPS motion frames
// on clean paths incur zero timer-sleep jitter while large keyframes/scene cuts
// and congested/slow paths pace smoothly to avoid Wi-Fi/TURN tail drops.
func framePacing(lan, slow, fastClean bool, kbps, bweKbps, nPkts int) (paceKbps, burstPkts, group int) {
	burstPkts = 8
	group = paceGroup
	if slow {
		if bweKbps > 0 {
			kbps = min(kbps, bweKbps)
		}
		if nPkts > 3 {
			return max(600, kbps*120/100), 4, paceGroup
		}
		return 0, burstPkts, group
	}
	if lan {
		return 0, burstPkts, group
	}
	if fastClean {
		if nPkts <= 28 {
			return 0, 24, 8
		}
		base := max(kbps, bweKbps)
		return max(24000, base*280/100), 24, 8
	}
	if nPkts > 8 {
		// A stale upward GCC estimate must not turn an entire scene cut
		// into one unpaced burst on long WAN or relay paths.
		base := max(kbps, min(bweKbps, kbps*125/100))
		return max(2400, base*155/100), 8, 4
	}
	return 0, burstPkts, group
}

func (s *Session) sendFrame(f *encodedFrame, pacer *videoPacer) {
	data := f.data
	now := native.NowUs()
	payloads := s.payloader.Payload(rtpMTU, data)
	if len(payloads) == 0 {
		return
	}
	ts, capUs := nextVideoTimestamp(f.capture, now, s.lastVideoTS, s.hasVideoTS)
	s.lastVideoTS = ts
	s.hasVideoTS = true
	// abs-capture-time: wall clock of the capture instant, NTP UQ32.32
	ageUs := max(int64(0), now-capUs)
	wall := time.Now().Add(-time.Duration(ageUs) * time.Microsecond)
	secs := uint64(wall.Unix()) + ntpEpochOffset
	frac := uint64(wall.Nanosecond()) * (1 << 32) / 1e9
	var act [8]byte
	binary.BigEndian.PutUint64(act[:], secs<<32|frac)

	s.mu.Lock()
	pd, ac, kbps := s.pdID, s.actID, s.vs.Kbps
	s.mu.Unlock()
	slow := s.slowPath.Load() || s.queueDelay.Load() >= 25
	fastClean := !slow && s.pathRTT.Load() > 0 && s.pathRTT.Load() <= 45 && s.recentLoss() < 5 && s.queueDelay.Load() < 12
	bweKbps := 0
	if s.bwe != nil {
		bweKbps = s.bwe.GetTargetBitrate() / 1000
	}
	nPkts := len(payloads)
	paceKbps, burstPkts, group := framePacing(s.lanPath.Load(), slow, fastClean, kbps, bweKbps, nPkts)
	var pdExt [3]byte
	if pd != 0 {
		pdExt = s.playoutDelayExt()
	}
	for i, p := range payloads {
		if !f.key && i > 0 && i%group == 0 && s.frameQueue.hasPendingKey() {
			return // newer keyframe is queued: stop pacing the stale delta frame immediately
		}
		if paceKbps > 0 && i%group == 0 && !pacer.wait(s.done, paceKbps, burstPkts, payloads[i:min(i+group, nPkts)]) {
			return
		}
		pkt := &rtp.Packet{Header: rtp.Header{Version: 2, Marker: i == nPkts-1, SequenceNumber: s.seq, Timestamp: ts}, Payload: p}
		s.seq++
		if pd != 0 {
			pkt.Header.SetExtension(pd, pdExt[:])
		}
		if ac != 0 && i == 0 {
			pkt.Header.SetExtension(ac, act[:])
		}
		if err := s.vtrack.WriteRTP(pkt); err != nil {
			return
		}
	}
	sent := native.NowUs()
	s.stFrames.Add(1)
	s.stBytes.Add(int64(len(data)))
	s.stEncUs.Add(int64(f.encode))
	s.stCapUs.Add(max(0, sent-capUs))
	s.stSubmitUs.Add(max(0, sent-now))
}

func (s *Session) sendVState() {
	s.mu.Lock()
	vs := s.vs
	s.mu.Unlock()
	s.sendCtl(map[string]any{"t": "vstate", "v": vs})
}

// ---------------------------------------------------------------- audio

func (s *Session) startAudio() {
	s.mediaMu.Lock()
	defer s.mediaMu.Unlock()
	if s.closed.Load() || s.atrack == nil || s.audio != nil {
		return
	}
	enc, err := opus.New(128000)
	if err != nil {
		log.Printf("opus: %v", err)
		return
	}
	s.mu.Lock()
	s.opusEnc = enc
	s.mu.Unlock()
	a, err := native.StartAudio(func(pcm []float32) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.opusEnc == nil {
			return
		}
		s.pcm = append(s.pcm, pcm...)
		for len(s.pcm) >= opus.FrameSamples*2 {
			pkt, err := s.opusEnc.Encode(s.pcm[:opus.FrameSamples*2])
			s.pcm = s.pcm[opus.FrameSamples*2:]
			if err == nil && s.connected.Load() {
				s.atrack.WriteSample(media.Sample{Data: append([]byte(nil), pkt...), Duration: 10 * time.Millisecond})
			}
		}
		if cap(s.pcm) > 1<<16 { // don't let the backing array grow forever
			s.pcm = append([]float32(nil), s.pcm...)
		}
	})
	if err != nil {
		s.mu.Lock()
		if s.opusEnc != nil {
			s.opusEnc.Close()
			s.opusEnc = nil
		}
		s.mu.Unlock()
		log.Printf("audio: %v", err)
		s.sendCtl(map[string]any{"t": "notice", "text": "无法采集声音: " + err.Error()})
		return
	}
	if s.closed.Load() {
		a.Stop()
		s.mu.Lock()
		if s.opusEnc != nil {
			s.opusEnc.Close()
			s.opusEnc = nil
		}
		s.mu.Unlock()
		return
	}
	s.audio = a
}

func (s *Session) stopAudio() {
	s.mediaMu.Lock()
	a := s.audio
	s.audio = nil
	s.mediaMu.Unlock()
	if a != nil {
		a.Stop()
	}
	s.mu.Lock()
	if s.opusEnc != nil {
		s.opusEnc.Close()
		s.opusEnc = nil
	}
	s.mu.Unlock()
}

// ---------------------------------------------------------------- cursor

func (s *Session) startCursor() {
	s.mediaMu.Lock()
	defer s.mediaMu.Unlock()
	if s.closed.Load() || s.cursor != nil {
		return
	}
	s.cursor = native.StartCursor(func(rgba []byte, w, h, hx, hy int) {
		img := &image.NRGBA{Pix: append([]byte(nil), rgba...), Stride: w * 4, Rect: image.Rect(0, 0, w, h)}
		var buf bytes.Buffer
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if enc.Encode(&buf, img) != nil {
			return
		}
		s.sendCtl(map[string]any{"t": "cursor", "png": base64.StdEncoding.EncodeToString(buf.Bytes()), "w": w, "h": h, "hx": hx, "hy": hy, "scale": cursorScale})
	})
	go s.cursorPosLoop()
}

func (s *Session) cursorPosLoop() {
	// Adaptive polling: 4 ms (250 Hz) while cursor is moving for ultra-crisp tracking,
	// relaxing to 16 ms (60 Hz) when stationary to save host CPU.
	fast := 4 * time.Millisecond
	idle := 16 * time.Millisecond
	curInterval := idle
	t := time.NewTicker(curInterval)
	defer t.Stop()
	var lx, ly, lv int = -1, -1, -1
	var lastMove time.Time
	for {
		select {
		case <-s.done:
			return
		case <-t.C:
		}
		x, y, vis := native.CursorPos()
		s.mu.Lock()
		d := s.display(s.vs.Display)
		s.mu.Unlock()
		in := x >= d.X && y >= d.Y && x < d.X+d.W && y < d.Y+d.H
		v := 0
		if vis {
			v |= 1
		}
		if in {
			v |= 2
		}
		if x == lx && y == ly && v == lv {
			if curInterval == fast && time.Since(lastMove) > 150*time.Millisecond {
				curInterval = idle
				t.Reset(curInterval)
			}
			continue
		}
		lx, ly, lv = x, y, v
		lastMove = time.Now()
		if curInterval != fast {
			curInterval = fast
			t.Reset(curInterval)
		}
		nx := clampU16(float64(x-d.X) / float64(max(1, d.W)))
		ny := clampU16(float64(y-d.Y) / float64(max(1, d.H)))
		var b [6]byte
		b[0] = 1
		binary.LittleEndian.PutUint16(b[1:], nx)
		binary.LittleEndian.PutUint16(b[3:], ny)
		b[5] = byte(v)
		if dc := s.dc[dcCur]; dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
			dc.Send(b[:])
		}
	}
}

func clampU16(f float64) uint16 {
	if f < 0 {
		return 0
	}
	if f >= 1 {
		return 65535
	}
	return uint16(f * 65535)
}

// ---------------------------------------------------------------- control channel

func (s *Session) sendCtl(v any) {
	dc := s.dc[dcCtl]
	if dc == nil || dc.ReadyState() != webrtc.DataChannelStateOpen {
		return
	}
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	dc.SendText(string(b))
}

func (s *Session) wireChannels() {
	if dc := s.dc[dcCtl]; dc != nil {
		dc.OnOpen(func() { s.onCtlOpen() })
		dc.OnMessage(func(m webrtc.DataChannelMessage) { s.onCtl(m.Data) })
	}
	if s.caps.View {
		return
	}
	if dc := s.dc[dcIn]; dc != nil {
		dc.OnMessage(func(m webrtc.DataChannelMessage) { s.onInput(m.Data) })
	}
	if dc := s.dc[dcKey]; dc != nil {
		dc.OnMessage(func(m webrtc.DataChannelMessage) { s.onInput(m.Data) })
	}
	if dc := s.dc[dcFile]; dc != nil {
		dc.OnMessage(func(m webrtc.DataChannelMessage) { s.files.onData(m.Data) })
	}
	if dc := s.dc[dcTerm]; dc != nil {
		dc.OnMessage(func(m webrtc.DataChannelMessage) {
			s.mediaMu.Lock()
			t := s.term
			s.mediaMu.Unlock()
			if t != nil {
				t.write(m.Data)
			}
		})
	}
}

func (s *Session) sendHello() {
	st := s.a.Cfg.Get()
	host := map[string]any{"name": st.Name, "os": hostOS(), "ver": Version, "id": st.DeviceID}
	caps := map[string]bool{
		"audio": s.atrack != nil, "files": st.AllowFiles && !s.caps.View, "clipboard": st.AllowClipboard && !s.caps.View, "terminal": st.AllowTerminal && termSupported && !s.caps.View,
		"tunnel": !st.DisableTunnel && !s.caps.View && s.kind != "ask",
		"power":  st.AllowPower && !s.caps.View, "privacy": !s.caps.View && hostOS() != "android", "block": !s.caps.View && hostOS() != "android", "pair": s.kind != "ask" && !s.caps.View, "viewOnly": s.caps.View, "enforcedView": true, "videoRecovery": true, "mobileNav": hostOS() == "android" && !s.caps.View, "matchRes": hostOSFn() == "windows" && !s.caps.View,
	}
	s.mu.Lock()
	displays := append([]native.Display(nil), s.displays...)
	fallbackErr := s.codecFallbackErr
	s.mu.Unlock()
	s.sendCtl(map[string]any{"t": "hello", "host": host, "displays": displays, "caps": caps, "auth": strings.SplitN(s.kind, ":", 2)[0]})
	if fallbackErr != "" {
		s.sendCtl(map[string]any{"t": "codec-fallback", "from": strings.TrimPrefix(s.mime, "video/"), "to": "H264", "reason": fallbackErr})
	}
}

func (s *Session) onCtlOpen() {
	s.sendHello()
	if s.noMedia() {
		return
	}
	st := s.a.Cfg.Get()
	s.sendVState()
	if !s.caps.View {
		s.startCursor()
	}
	if st.AllowAudio {
		s.startAudio()
	}
	if st.AllowClipboard && !s.caps.View {
		go s.clipLoop()
	}
}

type ctlMsg struct {
	NeedHello bool            `json:"needHello,omitempty"`
	Restart   bool            `json:"restart,omitempty"`
	RTT       int             `json:"rtt,omitempty"`
	Relayed   bool            `json:"relayed,omitempty"`
	T         string          `json:"t"`
	Video     *videoState     `json:"v,omitempty"`
	T0        float64         `json:"t0,omitempty"`
	On        bool            `json:"on,omitempty"`
	Action    int             `json:"action,omitempty"`
	Text      string          `json:"text,omitempty"`
	PNG       string          `json:"png,omitempty"`
	Name      string          `json:"name,omitempty"`
	Cols      int             `json:"cols,omitempty"`
	Rows      int             `json:"rows,omitempty"`
	Raw       json.RawMessage `json:"-"`
}

func allowedInView(t string) bool {
	switch t {
	case "ping", "video", "audio", "kf", "recover-video", "delivery", "bye":
		return true
	}
	return false
}

func (s *Session) onCtl(data []byte) {
	var m ctlMsg
	if json.Unmarshal(data, &m) != nil {
		return
	}
	if s.closed.Load() || (s.caps.View && !allowedInView(m.T)) {
		return
	}
	st := s.a.Cfg.Get()
	switch m.T {
	case "ping":
		// Replay metadata only. Starting cursor, audio or clipboard twice would
		// leak workers when the initial permissions message arrives late.
		if m.NeedHello {
			s.sendHello()
		}
		s.sendCtl(map[string]any{"t": "pong", "t0": m.T0, "th": float64(time.Now().UnixMicro()) / 1000})
	case "kf":
		s.requestKeyframe(false)
	case "recover-video":
		s.recoverVideo(m.Restart)
	case "delivery":
		s.observeClientDelivery(m.RTT, m.Relayed)
	case "video":
		if m.Video == nil {
			return
		}
		s.applyVideo(*m.Video)
	case "audio":
		if m.On && st.AllowAudio {
			s.startAudio()
		} else {
			s.stopAudio()
		}
	case "clip":
		if !st.AllowClipboard {
			return
		}
		if m.PNG != "" {
			if b, err := base64.StdEncoding.DecodeString(m.PNG); err == nil && len(b) < 16<<20 {
				native.SetClipPNG(b)
			}
		} else {
			native.SetClipText(m.Text)
		}
		s.clipSeq.Store(native.ClipSeq())
	case "privacy":
		ok := native.Privacy(m.On)
		s.privacy.Store(m.On && ok)
		s.sendCtl(map[string]any{"t": "privacy", "on": m.On && ok, "ok": ok})
	case "block":
		ok := native.BlockInput(m.On)
		s.blocking.Store(m.On && ok)
		s.sendCtl(map[string]any{"t": "block", "on": m.On && ok, "ok": ok})
	case "power":
		if st.AllowPower {
			native.Power(m.Action)
		}
	case "mobile.nav":
		native.MobileNav(m.Text)
	case "chat":
		s.a.emit(Event{Type: "chat", Session: s.id, Name: s.name, Detail: clip(m.Text, 2000)})
	case "pair":
		if s.kind == "ask" {
			return
		}
		p := Pairing{ID: randHex(6), Name: clip(m.Name, 48), Secret: randHex(32), Created: time.Now().Unix(), LastUsed: time.Now().Unix()}
		s.a.Cfg.Update(func(c *Settings) { c.Pairings = append(c.Pairings, p) })
		s.sendCtl(map[string]any{"t": "paired", "id": p.ID, "secret": p.Secret})
	case "term.open":
		if st.AllowTerminal && termSupported {
			s.mediaMu.Lock()
			if !s.closed.Load() {
				s.openTerminal(m.Cols, m.Rows)
			}
			s.mediaMu.Unlock()
		}
	case "term.size":
		s.mediaMu.Lock()
		t := s.term
		s.mediaMu.Unlock()
		if t != nil {
			t.resize(m.Cols, m.Rows)
		}
	case "term.close":
		s.mediaMu.Lock()
		t := s.term
		s.term = nil
		s.mediaMu.Unlock()
		if t != nil {
			t.close()
		}
	case "bye":
		s.Close("controller ended the session")
	default:
		if strings.HasPrefix(m.T, "fs.") && st.AllowFiles {
			s.files.onCtl(m.T, data)
		}
	}
}

// SendChat sends a chat line from the host user to the controller.
func (s *Session) SendChat(text string) { s.sendCtl(map[string]any{"t": "chat", "text": text}) }

func (s *Session) applyVideo(req videoState) {
	// Adaptive host display mode matching (fullscreen/mobile -> ultrawide Windows host).
	// Strictly skipped during view-only sessions so the controlled screen never flickers.
	modeSwitched := false
	if !s.caps.View && hostOSFn() == "windows" && !s.closed.Load() {
		s.mu.Lock()
		wasMatched := s.displayMatched
		targetDisplay := req.Display
		if targetDisplay == 0 && len(s.displays) > 0 {
			targetDisplay = s.display(req.Display).ID
		}
		s.mu.Unlock()
		mw, mh := req.AspectW, req.AspectH
		if mw <= 0 || mh <= 0 {
			mw, mh = req.W, req.H
		}
		if req.MatchRes && mw > 0 && mh > 0 {
			if matchDisplayModeFn(targetDisplay, mw, mh) {
				if s.closed.Load() {
					restoreDisplayModesFn()
					return
				}
				modeSwitched = true
				s.mu.Lock()
				s.displayMatched = true
				s.mu.Unlock()
			}
		} else if !req.MatchRes && wasMatched {
			restoreDisplayModesFn()
			modeSwitched = true
			s.mu.Lock()
			s.displayMatched = false
			s.mu.Unlock()
		}
		if modeSwitched {
			if ds := displaysFn(); len(ds) > 0 {
				s.mu.Lock()
				s.displays = ds
				s.mu.Unlock()
			}
		}
	}
	s.mu.Lock()
	cur := s.vs
	d := s.display(req.Display)
	fps := req.FPS
	if fps <= 0 {
		fps = cur.FPS
	}
	if fps > 240 {
		fps = 240
	}
	if capHz := normalizeRefreshCap(d.Refresh); capHz > 0 && fps > capHz {
		fps = capHz
	}
	if limit := s.a.Cfg.Get().MaxFPS; limit > 0 {
		fps = min(fps, limit)
	}
	w, h, fps := videoEnvelope(d, req.W, req.H, fps, req.Motion)
	max := req.MaxKbps
	if max <= 0 {
		max = autoKbpsForCodec(w, h, fps, s.codec)
	}
	if max > 500000 {
		max = 500000
	}
	cursor := req.Cursor
	if s.caps.View {
		cursor = "embed"
	}
	if cursor != "embed" {
		cursor = "local"
	}
	effMax := s.effectiveMaxKbps(max)
	nextKbps := min(cur.Kbps, effMax)
	if req.Kbps > 0 { // fixed bitrate requested
		nextKbps = min(req.Kbps, max)
	} else if (max > cur.MaxKbps || w*h > cur.W*cur.H || fps > cur.FPS) &&
		!s.slowPath.Load() && s.pathRTT.Load() <= 80 && s.recentLoss() < 10 && s.queueDelay.Load() < 15 && s.lastQueueDrops.Load() == 0 {
		// Immediately unlock higher bitrate when the user upgrades quality,
		// bitrate ceiling, resolution, or FPS on a healthy link instead of staying
		// trapped at an earlier lower-tier bitrate.
		want := effMax * 65 / 100
		if s.lanPath.Load() {
			want = effMax
		}
		if auto := min(effMax, autoKbpsForCodec(w, h, fps, s.codec)); auto > want {
			want = auto
		}
		if want > nextKbps {
			nextKbps = min(effMax, want)
		}
	}
	next := videoState{
		Motion:   req.Motion,
		Detail:   req.Detail,
		MatchRes: req.MatchRes && !s.caps.View && hostOSFn() == "windows",
		AspectW:  req.AspectW,
		AspectH:  req.AspectH,
		Display:  d.ID,
		W:        w,
		H:        h,
		FPS:      fps,
		MaxKbps:  max,
		Kbps:     nextKbps,
		Cursor:   cursor,
		Codec:    cur.Codec,
	}
	// Desktop backends support live cadence. Android's MediaCodec Surface
	// accepts max-fps-to-encoder only when configured, so rebuild on FPS changes.
	restart := modeSwitched || (hostOSFn() == "android" && next.FPS != cur.FPS) || next.Display != cur.Display || next.W != cur.W || next.H != cur.H || next.Cursor != cur.Cursor
	oldFPS := s.motion.FPS(cur.FPS)
	if restart || next.FPS != cur.FPS || next.Motion != cur.Motion {
		s.motion = runtimecore.Motion{}
	}
	liveFPS := s.motion.FPS(next.FPS)
	fpsChanged := liveFPS != oldFPS
	s.vs = next
	v := s.video
	s.mu.Unlock()
	if restart {
		if err := startVideoFn(s); err != nil {
			s.sendCtl(map[string]any{"t": "notice", "text": "切换画面失败: " + err.Error()})
		}
		s.requestKeyframe(true)
		return
	}
	if v != nil {
		if fpsChanged {
			v.SetFPS(liveFPS)
		}
		v.SetBitrate(next.Kbps)
	}
	s.sendVState()
}

func (s *Session) clipLoop() {
	s.clipSeq.Store(native.ClipSeq())
	t := time.NewTicker(300 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-t.C:
		}
		seq := native.ClipSeq()
		if seq == s.clipSeq.Load() {
			continue
		}
		s.clipSeq.Store(seq)
		if txt, ok := native.ClipText(); ok && txt != "" {
			if len(txt) <= 1<<20 {
				s.sendCtl(map[string]any{"t": "clip", "text": txt})
			}
			continue
		}
		if p := native.ClipPNG(); len(p) > 0 && len(p) <= 8<<20 {
			s.sendCtl(map[string]any{"t": "clip", "png": base64.StdEncoding.EncodeToString(p)})
		}
	}
}

// The native capture backend changes cadence before encoding. Don't resize
// the stream, touch the remote display mode, or invalidate the decoder DPB.
func (s *Session) tickMotion() int {
	s.mu.Lock()
	vs, v := s.vs, s.video
	// Android's Surface encoder currently cannot change FPS in place.
	if !vs.Motion || hostOSFn() == "android" || s.closed.Load() {
		s.mu.Unlock()
		return 0
	}
	before := s.motion.FPS(vs.FPS)
	congested := s.queueDelay.Load() >= 35 || s.recentLoss() >= 20 || s.lastQueueDrops.Load() > 0
	fps := s.motion.Step(vs.FPS, vs.W*vs.H, vs.Kbps, int(s.sentKbps.Load()), int(s.lastSentFPS.Load()),
		s.codec == native.CodecHEVC || s.codec == native.CodecAV1, congested)
	s.mu.Unlock()
	if before != fps && v != nil {
		v.SetFPS(fps)
	}
	return fps
}

func (s *Session) statsLoop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	failures := native.InputFailures()
	var lastInput, lastWarning time.Time
	var produced, sourceSeq uint64
	var lastCapture *native.Video
	for {
		select {
		case <-s.done:
			return
		case <-t.C:
		}
		if !s.caps.View && hostOS() == "windows" {
			if s.inputActive.Swap(false) {
				lastInput = time.Now()
			}
			count := native.InputFailures()
			if count != failures && time.Since(lastInput) < 3*time.Second && time.Since(lastWarning) > 15*time.Second {
				lastWarning = time.Now()
				log.Printf("session %s: Windows input delivery failed", shortID(s.id))
				s.sendCtl(map[string]any{"t": "notice", "text": "Windows 未接收部分键鼠输入。请先测试普通桌面。若仅管理员窗口无响应，请在被控端设置中选择「以管理员身份重启」并在本机确认。"})
			}
			failures = count
		}
		f := s.stFrames.Swap(0)
		s.lastSentFPS.Store(f)
		b := s.stBytes.Swap(0)
		sentKbps := b * 8 / 1000
		s.sentKbps.Store(sentKbps)
		e := s.stEncUs.Swap(0)
		c := s.stCapUs.Swap(0)
		tx := s.stSubmitUs.Swap(0)
		drops := s.stQueueDrops.Swap(0)
		s.lastQueueDrops.Store(drops)
		s.mu.Lock()
		pc := s.pc
		s.mu.Unlock()
		relayName, relayFallback := "", false
		if pc != nil && pc.SCTP() != nil {
			transport := pc.SCTP().Transport()
			if transport != nil && transport.ICETransport() != nil {
				pair, _ := transport.ICETransport().GetSelectedCandidatePair()
				if pair != nil && pair.Local != nil && pair.Remote != nil {
					relayed := pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay
					lan := !relayed &&
						(pair.Local.Typ == webrtc.ICECandidateTypeHost || pair.Local.Typ == webrtc.ICECandidateTypePrflx) &&
						(pair.Remote.Typ == webrtc.ICECandidateTypeHost || pair.Remote.Typ == webrtc.ICECandidateTypePrflx) &&
						isPrivateIP(pair.Local.Address) && isPrivateIP(pair.Remote.Address)
					s.lanPath.Store(lan)
					s.relayedPath.Store(relayed)
					if ps, ok := transport.ICETransport().GetSelectedCandidatePairStats(); ok {
						s.observeSelectedPair(ps, relayed)
					}
					if (s.relayName != "" || s.relayFallback) && pair.Local.Typ == webrtc.ICECandidateTypeRelay {
						relayName = s.relayName
						relayFallback = s.relayFallback
					}
				}
			}
		}
		s.tickBitrateRamp()
		motionFPS := s.tickMotion()
		s.mu.Lock()
		vs, v := s.vs, s.video
		s.mu.Unlock()
		rawBWE := 0
		if s.bwe != nil {
			rawBWE = s.bwe.GetTargetBitrate() / 1000
		}
		bwe := s.reportedBWE(rawBWE, vs.Kbps, sentKbps, drops)
		st := map[string]any{"t": "hstats", "fps": f, "kbps": sentKbps, "target": vs.Kbps, "bwe": bwe, "rawBwe": rawBWE, "w": vs.W, "h": vs.H, "codec": vs.Codec}
		if motionFPS > 0 {
			st["motionFps"] = motionFPS
		}
		st["queueMs"] = s.queueDelay.Load()
		st["baseRtt"] = s.minRTT.Load()
		if relayName != "" || relayFallback {
			st["relayName"] = relayName
			st["relayFallback"] = relayFallback
		}
		if v != nil {
			st["colorMode"] = v.ColorMode()
			seq := v.ChangeSeq()
			if v != lastCapture || seq < sourceSeq {
				sourceSeq = 0
				lastCapture = v
			}
			st["sourceUpdates"] = seq - sourceSeq
			sourceSeq = seq
		}
		if f > 0 {
			st["encMs"] = float64(e) / float64(f) / 1000
			st["hostMs"] = float64(c) / float64(f) / 1000
			st["sendMs"] = float64(tx) / float64(f) / 1000
		}
		current := s.encoderFrames.Load()
		st["encodedFrames"] = current - produced
		produced = current
		st["queueDrops"] = drops
		s.sendCtl(st)
	}
}

func (s *Session) info() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return map[string]any{"id": s.id, "name": s.name, "os": s.os, "ip": s.ip, "auth": s.kind, "view": s.caps.View, "since": s.started.Unix(), "video": s.vs}
}

// Close tears the session down (idempotent).
func (s *Session) Close(reason string) {
	if s.closed.Swap(true) {
		return
	}
	log.Printf("session %s closed: %s", shortID(s.id), reason)
	s.sendCtl(map[string]any{"t": "bye", "reason": reason})
	close(s.done)
	s.startMu.Lock()
	s.mu.Lock()
	v := s.video
	s.video = nil
	matched := s.displayMatched
	s.displayMatched = false
	pc := s.pc
	s.pc = nil
	releaseMux := s.releaseMux
	s.releaseMux = nil
	s.mu.Unlock()
	s.startMu.Unlock()
	if v != nil {
		stopVideoFn(v)
	}
	s.stopAudio()
	s.mediaMu.Lock()
	cur := s.cursor
	s.cursor = nil
	term := s.term
	s.term = nil
	s.mediaMu.Unlock()
	if cur != nil {
		cur.Stop()
	}
	if term != nil {
		term.close()
	}
	if s.files != nil {
		s.files.closeAll()
	}
	if !s.caps.View {
		releaseAllFn()
		if matched {
			restoreDisplayModesFn()
		}
	}
	if s.privacy.Load() {
		native.Privacy(false)
	}
	if s.blocking.Load() {
		native.BlockInput(false)
	}
	if pc != nil {
		pc.Close()
	}
	if releaseMux != nil {
		releaseMux()
	}
	if s.a != nil {
		s.a.sendTo(s.ctl, body{K: "bye", S: s.id, Reason: reason})
		s.a.sessionEnded(s)
	}
}

// captureDied restarts capture after the OS killed the stream (display sleep/wake,
// resolution change, transient ScreenCaptureKit interruptions), with backoff.
func (s *Session) captureDied(v *native.Video, reason string) {
	s.mu.Lock()
	current := s.video == v // v == nil: the initial start failed
	s.mu.Unlock()
	if !current || s.closed.Load() {
		return
	}
	log.Printf("session %s: capture stopped (%s) — restarting", shortID(s.id), reason)
	s.sendCtl(map[string]any{"t": "notice", "text": "画面采集中断，正在恢复…"})
	for i, wait := range []time.Duration{300 * time.Millisecond, time.Second, 3 * time.Second, 5 * time.Second, 10 * time.Second} {
		select {
		case <-s.done:
			return
		case <-time.After(wait):
		}
		displays := native.Displays()
		s.mu.Lock()
		replaced := s.video != nil && s.video != v
		if len(displays) > 0 {
			s.displays = displays
			if !replaced {
				d := s.display(s.vs.Display)
				if (d.PW > d.PH) != (s.vs.W > s.vs.H) {
					nw, nh, rate := videoEnvelope(d, s.caps.W, s.caps.H, s.vs.FPS, s.vs.Motion)
					s.vs.FPS = rate
					if nw > 0 && nh > 0 {
						s.vs.W, s.vs.H = nw, nh
					}
				}
			}
		}
		s.mu.Unlock()
		if replaced {
			return
		}
		if err := s.startVideo(); err == nil {
			log.Printf("session %s: capture restored (attempt %d)", shortID(s.id), i+1)
			s.requestKeyframe(true)
			return
		}
	}
	s.sendCtl(map[string]any{"t": "notice", "text": "无法恢复画面采集（屏幕可能已锁定或休眠）"})
}

// noMedia: port-mapping and terminal-only sessions never start screen capture.
func (s *Session) noMedia() bool { return s.caps.Mode == "tunnel" || s.caps.Mode == "terminal" }

// Refine a settled desktop with inter frames. Replacing it with a large IDR
// can both damage fine text and congest a slow relay. Bound the work per burst.
func (s *Session) sharpenLoop() {
	clock := time.NewTicker(100 * time.Millisecond)
	defer clock.Stop()
	var observed *native.Video
	var sequence, repair uint64
	var next time.Time
	remaining := 0
	for {
		select {
		case <-s.done:
			return
		case <-clock.C:
		}
		if !s.connected.Load() {
			continue
		}
		s.mu.Lock()
		v, vs := s.video, s.vs
		s.mu.Unlock()
		if v == nil {
			continue
		}
		seq, epoch := v.ChangeSeq(), s.repairSequence.Load()
		if v != observed {
			observed = v
			sequence = 0
			remaining = 0
		}
		now := time.Now()
		if seq != sequence || epoch != repair {
			if seq != sequence {
				s.lastSourceChange.Store(now.UnixNano())
				if s.detailRateUntil.Swap(0) != 0 {
					setBitrateFn(v, vs.Kbps)
				}
			}
			sequence, repair = seq, epoch
			remaining = 3
			if vs.Detail {
				remaining = 5
			}
			next = now.Add(200 * time.Millisecond)
		}
		if until := s.detailRateUntil.Load(); until != 0 && now.UnixNano() >= until && s.detailRateUntil.CompareAndSwap(until, 0) {
			setBitrateFn(v, vs.Kbps)
		}
		if now.Before(next) || seq == 0 {
			continue
		}
		if remaining > 0 {
			s.refineSettled(v, vs)
			remaining--
			next = now.Add(220 * time.Millisecond)
			if remaining == 0 {
				next = now.Add(3 * time.Second)
			}
		} else if vs.Detail {
			// A tiny inter-frame keeps a static text reference alive in receivers
			// which otherwise request a fresh, bandwidth-limited IDR after a pause.
			refineVideoFn(v)
			next = now.Add(3 * time.Second)
		}
	}
}

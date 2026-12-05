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
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/dtls/v3"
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
	Detail  bool   `json:"detail,omitempty"`
	Display uint32 `json:"display"`
	W       int    `json:"w"`
	H       int    `json:"h"`
	FPS     int    `json:"fps"`
	MaxKbps int    `json:"maxKbps"`
	Kbps    int    `json:"kbps"`
	Codec   string `json:"codec"`
	Cursor  string `json:"cursor"` // "local" (client draws it) | "embed"
}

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

	bweCh chan cc.BandwidthEstimator
	bwe   cc.BandwidthEstimator

	mu               sync.Mutex
	startMu          sync.Mutex
	video            *native.Video
	vs               videoState
	displays         []native.Display
	payloader        rtp.Payloader
	seq              uint16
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
	sentKbps     atomic.Int64
	lastSentFPS  atomic.Int64
	pathRTT      atomic.Int64
	minRTT       atomic.Int64
	minRTTAt     atomic.Int64
	queueDelay   atomic.Int64
	lanPath      atomic.Bool
	slowPath     atomic.Bool
	slowSince    atomic.Int64
	lossPermille atomic.Int64
	lossAt       atomic.Int64
	closed       atomic.Bool
	done         chan struct{}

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
		started: time.Now()}
	s.files = newFileManager(s)
	s.displays = native.Displays()
	if len(s.displays) == 0 {
		return nil, errors.New("no displays")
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

func autoKbps(w, h, fps int) int {
	// 0.12 bit/pixel/frame keeps desktop text crisp during motion; the post-motion
	// sharpening refresh (sharpenLoop) restores full detail once things settle.
	k := int(float64(w*h*fps) * 0.12 / 1000)
	if k < 8000 {
		k = 8000
	}
	if k > 120000 {
		k = 120000
	}
	return k
}

func (s *Session) initialVideo() videoState {
	d := s.primary()
	fps := min(s.caps.FPS, 240)
	if fps <= 0 {
		fps = 60
	}
	if d.Refresh > 0 && fps > d.Refresh {
		fps = d.Refresh
	}
	if m := s.a.Cfg.Get().MaxFPS; m > 0 && fps > m {
		fps = m
	}
	w, h := fitVideo(d, s.caps.W, s.caps.H, fps)
	max := min(s.caps.Kbps, 500000)
	if max <= 0 {
		max = autoKbps(w, h, fps)
	}
	cursor := "local"
	if s.caps.View {
		cursor = "embed"
	}
	initKbps := 10000
	if s.caps.Touch {
		initKbps = 6000
	}
	return videoState{Detail: s.caps.Detail, Display: d.ID, W: w, H: h, FPS: fps, MaxKbps: max, Kbps: min(max, initKbps), Cursor: cursor}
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
			SDPFmtpLine: "level-idx=5;profile=0;tier=0", RTCPFeedback: fb}})
	default:
		// Offer High (640034, Chrome/Safari/iOS/Android), Constrained High (640c34),
		// Main (4d0034), Constrained Baseline (42e01f), and Baseline (42001f) so
		// Chrome/Android negotiate High instead of falling back to Baseline while
		// the encoder emits High+CABAC.
		vc = append(vc,
			webrtc.RTPCodecParameters{PayloadType: 102, RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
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
	responder, err := nack.NewResponderInterceptor(nack.ResponderSize(runtimecore.HistoryPackets(s.vs.MaxKbps)))
	if err != nil {
		return err
	}
	ir.Add(responder)
	if err := webrtc.ConfigureRTCPReports(ir); err != nil {
		return err
	}
	vs := s.vs
	ccf, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		return gcc.NewSendSideBWE(
			gcc.SendSideBWEInitialBitrate(vs.Kbps*1000),
			gcc.SendSideBWEMinBitrate(min(800_000, vs.MaxKbps*1000)),
			gcc.SendSideBWEMaxBitrate(vs.MaxKbps*1000),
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

	// Tight ICE acceptance + fast DTLS retransmit cut connect time on both P2P and 4G/WAN.
	se.SetSrflxAcceptanceMinWait(80 * time.Millisecond)
	se.SetPrflxAcceptanceMinWait(80 * time.Millisecond)
	se.SetRelayAcceptanceMinWait(220 * time.Millisecond)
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
		route.Servers = s.a.systemRoutes.Select(ctx, route.Servers, s.caps.FreshRoute)
	}
	s.relayName, s.relayFallback = route.Name, route.UsedFallback
	pc, err := s.api.NewPeerConnection(webrtc.Configuration{ICEServers: route.Servers, ICETransportPolicy: route.Policy, BundlePolicy: webrtc.BundlePolicyMaxBundle})
	if err != nil {
		return err
	}
	s.pc = pc
	if e := <-s.bweCh; e != nil {
		s.bwe = e
		e.OnTargetBitrateChange(s.onBWE)
	}

	tunnel := s.noMedia()
	if !tunnel {
		// Leave SDPFmtpLine empty so Pion binds to whichever profile the peer negotiated.
		s.vtrack, err = webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: s.mime, ClockRate: 90000}, "video", "wpr")
		if err != nil {
			return err
		}
		if s.vsend, err = pc.AddTrack(s.vtrack); err != nil {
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
	if s.a.Cfg.Get().AllowAudio && !tunnel {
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

	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		ci := c.ToJSON()
		b, _ := json.Marshal(ci)
		s.a.sendTo(s.ctl, body{K: "ice", S: s.id, C: b})
	})
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		log.Printf("session %s: %s", s.id[:8], st)
		switch st {
		case webrtc.PeerConnectionStateConnected:
			if !s.connected.Swap(true) && !s.noMedia() {
				if t := pc.SCTP(); t != nil && t.Transport() != nil && t.Transport().ICETransport() != nil {
					ice := t.Transport().ICETransport()
					if ps, ok := ice.GetSelectedCandidatePairStats(); ok {
						pair, _ := ice.GetSelectedCandidatePair()
						relayed := pair != nil && (pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay)
						lan := pair != nil && pair.Local.Typ == webrtc.ICECandidateTypeHost && pair.Remote.Typ == webrtc.ICECandidateTypeHost
						s.lanPath.Store(lan)
						s.observePath(int(ps.CurrentRoundTripTime*1000), relayed)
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
	// Warm capture + encoder while ICE/DTLS run, so the first frame is ready on connect.
	go func() {
		if tunnel {
			return
		}
		if err := s.startVideo(); err != nil {
			log.Printf("session %s: %v", s.id[:8], err)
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
	fp := pake.Fingerprint(sdp)
	m, _ := base64.StdEncoding.DecodeString(mac)
	if fp == "" || !pake.Equal(m, pake.Bind(s.isk, "ctl", fp)) {
		log.Printf("session %s: answer fingerprint MAC mismatch — possible MITM, closing", s.id[:8])
		s.Close("fingerprint mismatch")
		return
	}
	if err := s.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		log.Printf("session %s: set answer: %v", s.id[:8], err)
		s.Close("bad answer")
		return
	}
	if s.vsend == nil { // tunnel-only session: no media
		s.mu.Lock()
		s.remoteSet = true
		pend := s.pendICE
		s.pendICE = nil
		s.mu.Unlock()
		for _, c := range pend {
			s.pc.AddICECandidate(c)
		}
		return
	}
	s.mu.Lock()
	for _, e := range s.vsend.GetParameters().HeaderExtensions {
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
		s.pc.AddICECandidate(c)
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
	s.pc.AddICECandidate(c)
}

func (s *Session) signalLost() {
	if s.pc == nil || s.pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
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
	old := s.video
	s.video = nil
	s.mu.Unlock()
	if old != nil {
		old.Stop()
	}
	log.Printf("session %s: capture start %dx%d@%d %s", s.id[:8], vs.W, vs.H, vs.FPS, s.mime)
	v, err := native.StartVideo(native.VideoConfig{
		DisplayID: vs.Display, Width: vs.W, Height: vs.H, FPS: vs.FPS, BitrateKbps: vs.Kbps,
		Codec: s.codec, ShowCursor: vs.Cursor == "embed",
		CanEncode: func() bool { return s.frameQueue.canEncode(s.slowPath.Load()) },
	}, s.onFrame)
	if err != nil {
		return fmt.Errorf("capture: %w", err)
	}
	log.Printf("session %s: capture running", s.id[:8])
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

// A settled desktop may spend more bits on one picture. The RTP pacer keeps
// using the network budget; this temporary hint only affects encoder quality.
func (s *Session) stillBudget(v *native.Video, vs videoState) {
	if !vs.Detail {
		return
	}
	target := min(vs.MaxKbps, max(vs.Kbps, min(24000, vs.W*vs.H/150)))
	if target <= vs.Kbps {
		return
	}
	s.detailRateUntil.Store(time.Now().Add(850 * time.Millisecond).UnixNano())
	v.SetBitrate(target)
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
		if changed := s.lastSourceChange.Load(); changed != 0 && time.Since(time.Unix(0, changed)) > 350*time.Millisecond {
			s.stillBudget(v, vs)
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

func (s *Session) observePath(rtt int, relayed bool) {
	if rtt <= 0 || rtt > 5000 {
		return
	}
	now := time.Now().UnixNano()
	s.pathRTT.Store(int64(rtt))
	if relayed {
		s.lanPath.Store(false)
	}
	// Track a 30-second sliding min-RTT baseline to distinguish real queue buildup from flat-RTT random loss.
	minR := s.minRTT.Load()
	minAt := s.minRTTAt.Load()
	if minR <= 0 || int64(rtt) <= minR || now-minAt > int64(30*time.Second) {
		minR = int64(rtt)
		s.minRTT.Store(minR)
		s.minRTTAt.Store(now)
	}
	qd := max(int64(0), int64(rtt)-minR)
	s.queueDelay.Store(qd)

	slow := rtt >= 240 || (relayed && rtt >= 140)
	if s.slowPath.Swap(slow) == slow || !slow {
		return
	}
	s.slowSince.Store(now)
	s.mu.Lock()
	s.vs.Kbps = min(s.vs.Kbps, 3000)
	v, kbps := s.video, s.vs.Kbps
	s.mu.Unlock()
	if v != nil {
		v.SetBitrate(kbps)
	}
}

func (s *Session) onBWE(bps int) {
	s.mu.Lock()
	target := bps / 1000 * 95 / 100
	if s.slowPath.Load() && time.Since(time.Unix(0, s.slowSince.Load())) < 3*time.Second {
		target = min(target, 3000)
	}
	loss := s.recentLoss()
	qd := s.queueDelay.Load()
	rtt := s.pathRTT.Load()
	// True LAN with negligible RTT and loss: ramp aggressively up toward MaxKbps.
	if s.lanPath.Load() && rtt > 0 && rtt <= 15 && loss < 5 && target < s.vs.MaxKbps && s.sentKbps.Load() > 0 {
		target = max(target, min(s.vs.MaxKbps, s.vs.Kbps*135/100))
	}
	if target > s.vs.MaxKbps {
		target = s.vs.MaxKbps
	}
	if target < s.vs.Kbps && loss < 20 && (!s.slowPath.Load() || s.lastSentFPS.Load() < 4) && s.sentKbps.Load()*10 < int64(s.vs.Kbps)*6 {
		// Application-limited: a quiet desktop sends far below the target, and GCC
		// then caps its estimate near what it saw. That is not congestion — keep
		// the current bitrate so the next burst of motion is not starved.
		s.mu.Unlock()
		return
	}
	// Random wireless loss guard (Wi-Fi/4G): if queuing delay is flat (<18 ms) and
	// packet loss is mild (<5.5%), hold at least 85% of bitrate instead of cliff-dropping.
	if target < s.vs.Kbps && qd < 18 && loss > 0 && loss < 55 {
		target = max(target, s.vs.Kbps*85/100)
	}
	// Real congestion pressure (bufferbloat >= 35 ms): trim early before tail drops hit.
	if qd >= 35 && s.sentKbps.Load()*10 >= int64(s.vs.Kbps)*5 {
		target = min(target, s.vs.Kbps*85/100)
	}
	floor := 1200
	if loss > 100 { // >10% real loss: allow going lower
		floor = 800
	}
	if target < floor {
		target = min(floor, s.vs.MaxKbps)
	}
	change := target - s.vs.Kbps
	if change < 0 {
		change = -change
	}
	if change*20 < s.vs.Kbps { // ignore <5% wiggles
		s.mu.Unlock()
		return
	}
	s.vs.Kbps = target
	v := s.video
	s.mu.Unlock()
	if v != nil && time.Now().UnixNano() >= s.detailRateUntil.Load() {
		v.SetBitrate(target)
	}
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

func (s *Session) sendFrame(f *encodedFrame, pacer *videoPacer) {
	capUs, data := f.capture, f.data
	now := native.NowUs()
	payloads := s.payloader.Payload(rtpMTU, data)
	ts := uint32(capUs * 9 / 100) // 90 kHz from the capture clock
	// abs-capture-time: wall clock of the capture instant, NTP UQ32.32
	wall := time.Now().Add(-time.Duration(now-capUs) * time.Microsecond)
	secs := uint64(wall.Unix()) + ntpEpochOffset
	frac := uint64(wall.Nanosecond()) * (1 << 32) / 1e9
	var act [8]byte
	binary.BigEndian.PutUint64(act[:], secs<<32|frac)

	s.mu.Lock()
	pd, ac, kbps := s.pdID, s.actID, s.vs.Kbps
	s.mu.Unlock()
	slow := s.slowPath.Load() || s.queueDelay.Load() >= 25
	// Small interactive delta frames (<=8 packets) go straight to the wire with 0 ms pacing delay.
	// Large frames (keyframes / scene cuts) always pace smoothly to prevent Wi-Fi/4G/relay tail drops.
	nPkts := len(payloads)
	paceKbps := 0
	burstPkts := 8
	group := paceGroup
	if slow {
		if s.bwe != nil {
			if estimate := s.bwe.GetTargetBitrate() / 1000; estimate > 0 {
				kbps = min(kbps, estimate)
			}
		}
		if nPkts > 3 {
			paceKbps = max(600, kbps*120/100)
			burstPkts = 4
		}
	} else if nPkts > 8 && !s.lanPath.Load() {
		base := kbps
		if s.bwe != nil {
			if estimate := s.bwe.GetTargetBitrate() / 1000; estimate > base {
				base = estimate
			}
		}
		paceKbps = max(4000, base*220/100)
		burstPkts = 8
		group = 4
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
			pkt.Header.SetExtension(pd, []byte{0, 0, 0}) // min = max = 0: render immediately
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
	if s.atrack == nil || s.audio != nil {
		return
	}
	enc, err := opus.New(128000)
	if err != nil {
		log.Printf("opus: %v", err)
		return
	}
	s.opusEnc = enc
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
		log.Printf("audio: %v", err)
		s.sendCtl(map[string]any{"t": "notice", "text": "无法采集声音: " + err.Error()})
		return
	}
	s.audio = a
}

func (s *Session) stopAudio() {
	if s.audio != nil {
		s.audio.Stop()
		s.audio = nil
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
	if s.cursor != nil {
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
			if s.term != nil {
				s.term.write(m.Data)
			}
		})
	}
}

func (s *Session) onCtlOpen() {
	st := s.a.Cfg.Get()
	host := map[string]any{"name": st.Name, "os": hostOS(), "ver": Version, "id": st.DeviceID}
	caps := map[string]bool{
		"audio": s.atrack != nil, "files": st.AllowFiles && !s.caps.View, "clipboard": st.AllowClipboard && !s.caps.View, "terminal": st.AllowTerminal && termSupported && !s.caps.View,
		"tunnel": !st.DisableTunnel && !s.caps.View && s.kind != "ask",
		"power":  st.AllowPower && !s.caps.View, "privacy": !s.caps.View, "block": !s.caps.View, "pair": s.kind != "ask" && !s.caps.View, "viewOnly": s.caps.View, "enforcedView": true, "videoRecovery": true,
	}
	s.mu.Lock()
	displays := append([]native.Display(nil), s.displays...)
	fallbackErr := s.codecFallbackErr
	s.mu.Unlock()
	s.sendCtl(map[string]any{"t": "hello", "host": host, "displays": displays, "caps": caps, "auth": strings.SplitN(s.kind, ":", 2)[0]})
	if fallbackErr != "" {
		s.sendCtl(map[string]any{"t": "codec-fallback", "from": strings.TrimPrefix(s.mime, "video/"), "to": "H264", "reason": fallbackErr})
	}
	if s.noMedia() {
		return
	}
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
	Restart bool            `json:"restart,omitempty"`
	RTT     int             `json:"rtt,omitempty"`
	Relayed bool            `json:"relayed,omitempty"`
	T       string          `json:"t"`
	Video   *videoState     `json:"v,omitempty"`
	T0      float64         `json:"t0,omitempty"`
	On      bool            `json:"on,omitempty"`
	Action  int             `json:"action,omitempty"`
	Text    string          `json:"text,omitempty"`
	PNG     string          `json:"png,omitempty"`
	Name    string          `json:"name,omitempty"`
	Cols    int             `json:"cols,omitempty"`
	Rows    int             `json:"rows,omitempty"`
	Raw     json.RawMessage `json:"-"`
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
		s.sendCtl(map[string]any{"t": "pong", "t0": m.T0, "th": float64(time.Now().UnixMicro()) / 1000})
	case "kf":
		s.requestKeyframe(false)
	case "recover-video":
		s.recoverVideo(m.Restart)
	case "delivery":
		s.observePath(m.RTT, m.Relayed)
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
			s.openTerminal(m.Cols, m.Rows)
		}
	case "term.size":
		if s.term != nil {
			s.term.resize(m.Cols, m.Rows)
		}
	case "term.close":
		if s.term != nil {
			s.term.close()
			s.term = nil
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
	if d.Refresh > 0 && fps > d.Refresh {
		fps = d.Refresh
	}
	if limit := s.a.Cfg.Get().MaxFPS; limit > 0 {
		fps = min(fps, limit)
	}
	w, h := fitVideo(d, req.W, req.H, fps)
	max := req.MaxKbps
	if max <= 0 {
		max = autoKbps(w, h, fps)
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
	next := videoState{Detail: req.Detail, Display: d.ID, W: w, H: h, FPS: fps, MaxKbps: max, Kbps: min(cur.Kbps, max), Cursor: cursor, Codec: cur.Codec}
	// FPS changes update live without restarting capture or emitting an IDR freeze.
	restart := next.Display != cur.Display || next.W != cur.W || next.H != cur.H || next.Cursor != cur.Cursor
	fpsChanged := next.FPS != cur.FPS
	if req.Kbps > 0 { // fixed bitrate requested
		next.Kbps = min(req.Kbps, max)
	}
	s.vs = next
	v := s.video
	s.mu.Unlock()
	if s.bwe != nil {
		if g, ok := s.bwe.(*gcc.SendSideBWE); ok {
			_ = g // max bitrate is fixed at creation in pion's GCC; clamp happens in onBWE
		}
	}
	if restart {
		if err := s.startVideo(); err != nil {
			s.sendCtl(map[string]any{"t": "notice", "text": "切换画面失败: " + err.Error()})
		}
		s.requestKeyframe(true)
		return
	}
	if v != nil {
		if fpsChanged {
			v.SetFPS(next.FPS)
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

func (s *Session) statsLoop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	var produced, sourceSeq uint64
	var lastCapture *native.Video
	for {
		select {
		case <-s.done:
			return
		case <-t.C:
		}
		f := s.stFrames.Swap(0)
		s.lastSentFPS.Store(f)
		b := s.stBytes.Swap(0)
		s.sentKbps.Store(b * 8 / 1000)
		e := s.stEncUs.Swap(0)
		c := s.stCapUs.Swap(0)
		tx := s.stSubmitUs.Swap(0)
		drops := s.stQueueDrops.Swap(0)
		s.mu.Lock()
		vs, v := s.vs, s.video
		s.mu.Unlock()
		bwe := 0
		if s.bwe != nil {
			bwe = s.bwe.GetTargetBitrate() / 1000
		}
		st := map[string]any{"t": "hstats", "fps": f, "kbps": b * 8 / 1000, "target": vs.Kbps, "bwe": bwe, "w": vs.W, "h": vs.H, "codec": vs.Codec}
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
		if (s.relayName != "" || s.relayFallback) && s.pc.SCTP() != nil {
			transport := s.pc.SCTP().Transport()
			if transport != nil && transport.ICETransport() != nil {
				pair, _ := transport.ICETransport().GetSelectedCandidatePair()
				if pair != nil && pair.Local != nil && pair.Local.Typ == webrtc.ICECandidateTypeRelay {
					st["relayName"] = s.relayName
					st["relayFallback"] = s.relayFallback
				}
			}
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
	log.Printf("session %s closed: %s", s.id[:8], reason)
	s.sendCtl(map[string]any{"t": "bye", "reason": reason})
	close(s.done)
	s.startMu.Lock()
	s.mu.Lock()
	v := s.video
	s.video = nil
	s.mu.Unlock()
	s.startMu.Unlock()
	if v != nil {
		v.Stop()
	}
	s.stopAudio()
	if s.cursor != nil {
		s.cursor.Stop()
	}
	if s.term != nil {
		s.term.close()
	}
	s.files.closeAll()
	if !s.caps.View {
		native.ReleaseAll()
	}
	if s.privacy.Load() {
		native.Privacy(false)
	}
	if s.blocking.Load() {
		native.BlockInput(false)
	}
	if s.pc != nil {
		s.pc.Close()
	}
	s.a.sendTo(s.ctl, body{K: "bye", S: s.id, Reason: reason})
	s.a.sessionEnded(s)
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
	log.Printf("session %s: capture stopped (%s) — restarting", s.id[:8], reason)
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
		}
		s.mu.Unlock()
		if replaced {
			return
		}
		if err := s.startVideo(); err == nil {
			log.Printf("session %s: capture restored (attempt %d)", s.id[:8], i+1)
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
					v.SetBitrate(vs.Kbps)
				}
			}
			sequence, repair = seq, epoch
			remaining = 3
			if vs.Detail {
				remaining = 5
			}
			next = now.Add(350 * time.Millisecond)
		}
		if until := s.detailRateUntil.Load(); until != 0 && now.UnixNano() >= until && s.detailRateUntil.CompareAndSwap(until, 0) {
			v.SetBitrate(vs.Kbps)
		}
		if now.Before(next) || seq == 0 {
			continue
		}
		if remaining > 0 {
			s.stillBudget(v, vs)
			v.Refine()
			remaining--
			next = now.Add(450 * time.Millisecond)
			if remaining == 0 {
				next = now.Add(3 * time.Second)
			}
		} else if vs.Detail {
			// A tiny inter-frame keeps a static text reference alive in receivers
			// which otherwise request a fresh, bandwidth-limited IDR after a pause.
			v.Refine()
			next = now.Add(3 * time.Second)
		}
	}
}

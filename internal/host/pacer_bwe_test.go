package host

import (
	"strings"
	"testing"
	"time"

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
}

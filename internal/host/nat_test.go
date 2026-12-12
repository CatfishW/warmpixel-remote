package host

import (
	"context"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type fakeUDPMux struct {
	closed atomic.Int32
}

func (f *fakeUDPMux) GetConn(string, net.Addr) (net.PacketConn, error) { return nil, nil }
func (f *fakeUDPMux) RemoveConnByUfrag(string)                         {}
func (f *fakeUDPMux) Close() error                                     { f.closed.Add(1); return nil }
func (f *fakeUDPMux) GetListenAddresses() []net.Addr                   { return nil }

func TestNATPuncherSymmetricStridePrediction(t *testing.T) {
	p := newNATPuncher()
	mid := "0"
	idx := uint16(0)
	c1 := webrtc.ICECandidateInit{
		Candidate:     "candidate:1 1 udp 1686052607 203.0.113.5 41000 typ srflx raddr 0.0.0.0 rport 0",
		SDPMid:        &mid,
		SDPMLineIndex: &idx,
	}
	c2 := webrtc.ICECandidateInit{
		Candidate:     "candidate:2 1 udp 1686052606 203.0.113.5 41002 typ srflx raddr 0.0.0.0 rport 0",
		SDPMid:        &mid,
		SDPMLineIndex: &idx,
	}
	// Single srflx port shouldn't trigger immediate symmetric burst.
	if got := p.observe(c1); len(got) != 0 {
		t.Fatalf("expected 0 immediate predictions after 1 port, got %d", len(got))
	}
	// Second different port on same IP -> stride=+2 Symmetric NAT detected!
	got := p.observe(c2)
	if len(got) < 4 {
		t.Fatalf("expected symmetric NAT predicted candidates, got %d", len(got))
	}
	found41004 := false
	found41006 := false
	for _, cand := range got {
		if strings.Contains(cand.Candidate, "203.0.113.5 41004 typ srflx") {
			found41004 = true
		}
		if strings.Contains(cand.Candidate, "203.0.113.5 41006 typ srflx") {
			found41006 = true
		}
	}
	if !found41004 || !found41006 {
		t.Fatalf("expected stride +2 predicted ports 41004 & 41006, got: %+v", got)
	}
}

func TestNATPuncherDelayedFan(t *testing.T) {
	p := newNATPuncher()
	mid := "0"
	idx := uint16(0)
	p.observe(webrtc.ICECandidateInit{
		Candidate:     "candidate:1 1 udp 1686052607 198.51.100.9 50000 typ srflx raddr 0.0.0.0 rport 0",
		SDPMid:        &mid,
		SDPMLineIndex: &idx,
	})
	fan := p.delayedFan()
	if len(fan) != 6 {
		t.Fatalf("expected 6 delayed fan ports, got %d", len(fan))
	}
}

func TestParseUPnPControlURL(t *testing.T) {
	xml := []byte(`
	<root><device><serviceList><service>
		<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
		<controlURL>/ctl/IPConn</controlURL>
	</service></serviceList></device></root>`)
	ctrl, svc, ok := parseUPnPControlURL("http://192.168.1.1:49152/rootDesc.xml", xml)
	if !ok {
		t.Fatal("failed to parse UPnP control URL")
	}
	if ctrl != "http://192.168.1.1:49152/ctl/IPConn" || svc != "urn:schemas-upnp-org:service:WANIPConnection:1" {
		t.Fatalf("unexpected result: ctrl=%q svc=%q", ctrl, svc)
	}
}

func TestNATManagerRefcountedLazyRetirement(t *testing.T) {
	var ips atomic.Value
	ips.Store([]string{"192.168.1.10"})

	var created []*fakeUDPMux
	n := &natManager{
		lanIPsFn: func() []string { return ips.Load().([]string) },
		newMuxFn: func(port int) (ice.UDPMux, error) {
			m := &fakeUDPMux{}
			created = append(created, m)
			return m, nil
		},
		mapUPnPFn: func(ctx context.Context, localPort int) (string, int, bool) {
			return "203.0.113.10", localPort, true
		},
		mapPMPFn: func(ctx context.Context, localPort int) (string, int, bool) {
			return "", 0, false
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Kick initial mapping and wait until external endpoint is recorded.
	n.ensure(ctx)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if ip, p := n.mappedEndpoint(); ip == "203.0.113.10" && p == 47471 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if ip, p := n.mappedEndpoint(); ip != "203.0.113.10" || p != 47471 {
		t.Fatalf("expected mapped endpoint 203.0.113.10:47471, got %s:%d", ip, p)
	}

	// Acquire a mapped lease for an active session.
	mux1, extIP, extPort, release := n.acquireMapped(ctx)
	if mux1 == nil || release == nil || extIP != "203.0.113.10" || extPort != 47471 {
		t.Fatalf("expected valid mapped lease, got mux=%v ip=%q port=%d rel=%v", mux1, extIP, extPort, release != nil)
	}
	if len(created) != 1 {
		t.Fatalf("expected 1 mux created, got %d", len(created))
	}

	// Switch LAN network while the session is still active: old mux must NOT close yet.
	ips.Store([]string{"10.0.0.25"})
	n.ensure(ctx)
	if len(created) != 2 {
		t.Fatalf("expected 2nd mux after network switch, got %d", len(created))
	}
	if got := created[0].closed.Load(); got != 0 {
		t.Fatalf("retired mux was closed while still leased by active session (closed=%d)", got)
	}

	// Releasing twice must close the retired mux exactly once and never touch the new mux.
	release()
	release()
	if got := created[0].closed.Load(); got != 1 {
		t.Fatalf("expected retired mux to close exactly once on final release, got %d", got)
	}
	if got := created[1].closed.Load(); got != 0 {
		t.Fatalf("active new mux should remain open, got closed=%d", got)
	}
}

func TestNATManagerUnmappedDoesNotBindSessionUDPMux(t *testing.T) {
	mux := &fakeUDPMux{}
	a := &Agent{
		nat: natManager{
			lanIPsFn: func() []string { return []string{"192.168.1.20"} },
			newMuxFn: func(port int) (ice.UDPMux, error) { return mux, nil },
			mapUPnPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "", 0, false
			},
			mapPMPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "", 0, false
			},
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Unmapped natManager must not hand out a fixed UDPMux lease.
	gotMux, extIP, extPort, release := a.nat.acquireMapped(ctx)
	if gotMux != nil || extIP != "" || extPort != 0 || release != nil {
		t.Fatalf("expected no UDPMux lease when unmapped, got mux=%v ip=%q port=%d rel=%v", gotMux, extIP, extPort, release != nil)
	}

	// Session.buildAPI must leave mappedExtPort=0 and releaseMux=nil so Pion uses ephemeral outbound UDP sockets.
	s := &Session{a: a}
	if err := s.buildAPI(); err != nil {
		t.Fatalf("buildAPI failed: %v", err)
	}
	if s.releaseMux != nil || s.mappedExtIP != "" || s.mappedExtPort != 0 {
		t.Fatalf("expected unmapped session to skip SetICEUDPMux, got ext=%s:%d rel=%v", s.mappedExtIP, s.mappedExtPort, s.releaseMux != nil)
	}

	// Conversely, once UPnP mapping succeeds, buildAPI acquires a refcounted lease and Close releases it.
	var ips2 atomic.Value
	ips2.Store([]string{"192.168.1.21"})
	mux2 := &fakeUDPMux{}
	a2 := &Agent{
		nat: natManager{
			lanIPsFn: func() []string { return ips2.Load().([]string) },
			newMuxFn: func(port int) (ice.UDPMux, error) {
				if ips2.Load().([]string)[0] == "192.168.1.21" {
					return mux2, nil
				}
				return &fakeUDPMux{}, nil
			},
			mapUPnPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "198.51.100.77", localPort, true
			},
			mapPMPFn: func(ctx context.Context, localPort int) (string, int, bool) {
				return "", 0, false
			},
		},
	}
	a2.nat.ensure(ctx)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if ip, p := a2.nat.mappedEndpoint(); ip == "198.51.100.77" && p == 47471 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	s2 := &Session{id: "mapped-1", a: a2, done: make(chan struct{})}
	s2.caps.View = true
	if err := s2.buildAPI(); err != nil {
		t.Fatalf("mapped buildAPI failed: %v", err)
	}
	if s2.releaseMux == nil || s2.mappedExtIP != "198.51.100.77" || s2.mappedExtPort != 47471 {
		t.Fatalf("expected mapped session lease 198.51.100.77:47471, got %s:%d rel=%v", s2.mappedExtIP, s2.mappedExtPort, s2.releaseMux != nil)
	}
	// Retire mux2 via network switch while s2 is alive, then close s2 and verify mux2 closes lazily.
	ips2.Store([]string{"10.1.2.3"})
	a2.nat.ensure(ctx)
	if mux2.closed.Load() != 0 {
		t.Fatalf("mux2 closed prematurely while s2 still active")
	}
	s2.a = nil
	s2.Close("done")
	if s2.releaseMux != nil {
		t.Fatal("expected Close to release and clear mux lease")
	}
	if mux2.closed.Load() != 1 {
		t.Fatalf("expected retired mux2 to close once on Session.Close, got %d", mux2.closed.Load())
	}
}

package signal

import (
	"fmt"
	"net"
	"testing"
)

func TestRelayPeers(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.0.1.2", "172.16.8.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "224.1.1.1", "::1", "::ffff:192.168.0.1", "198.18.0.1", "255.255.255.255"} {
		if publicRelayPeer(net.ParseIP(ip)) {
			t.Fatalf("accepted reserved peer %s", ip)
		}
	}
	if !publicRelayPeer(net.ParseIP("1.1.1.1")) {
		t.Fatal("public peer rejected")
	}
}
func TestAllocationReservations(t *testing.T) {
	q := relayQuota{slots: map[string]allocationSlot{}, limit: 12}
	src := func(i int) net.Addr {
		v, _ := net.ResolveUDPAddr("udp", fmt.Sprintf("192.0.2.1:%d", 40000+i))
		return v
	}
	for i := 0; i < 8; i++ {
		if !q.admit("user", "realm", src(i)) {
			t.Fatal(i)
		}
		q.created(src(i), nil, "udp", "user", "realm", nil, 0)
	}
	if q.admit("user", "realm", src(8)) {
		t.Fatal("quota exceeded")
	}
	q.deleted(src(1), nil, "udp", "user", "realm")
	if !q.admit("user", "realm", src(8)) {
		t.Fatal("slot not released")
	}
}

func TestMediaSocketLocalHairpin(t *testing.T) {
	pc1, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc1.Close()
	pc2, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc2.Close()
	p1 := pc1.LocalAddr().(*net.UDPAddr).Port
	p2 := pc2.LocalAddr().(*net.UDPAddr).Port
	minP, maxP := min(p1, p2), max(p1, p2)
	pub := net.ParseIP("8.8.8.8")
	m1 := &mediaSocket{PacketConn: pc1, self: pub, min: minP, max: maxP}
	m2 := &mediaSocket{PacketConn: pc2, self: pub, min: minP, max: maxP}

	// Direct loopback destinations remain blocked; only c.self within [min,max] hairpins.
	if _, err := m1.WriteTo([]byte("x"), &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: p2}); err == nil {
		t.Fatal("loopback destination should be rejected")
	}
	if _, err := m1.WriteTo([]byte("x"), &net.UDPAddr{IP: pub, Port: maxP + 1}); err == nil {
		t.Fatal("out-of-range self port should be rejected")
	}
	if _, err := m1.WriteTo([]byte("hello"), &net.UDPAddr{IP: pub, Port: p2}); err != nil {
		t.Fatalf("hairpin write failed: %v", err)
	}
	buf := make([]byte, 32)
	n, from, err := m2.ReadFrom(buf)
	if err != nil {
		t.Fatalf("hairpin read failed: %v", err)
	}
	if string(buf[:n]) != "hello" {
		t.Fatalf("got %q, want hello", string(buf[:n]))
	}
	u := from.(*net.UDPAddr)
	if !u.IP.Equal(pub) || u.Port != p1 {
		t.Fatalf("hairpin src = %v, want %v:%d", u, pub, p1)
	}
}

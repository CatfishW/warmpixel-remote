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

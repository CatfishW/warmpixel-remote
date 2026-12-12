package host

import (
	"net"
	"testing"
)

func TestVirtualInterfaceAndIPFilters(t *testing.T) {
	for _, skip := range []string{"lo0", "awdl0", "llw0", "anpi0", "bridge0", "docker0", "veth92ab", "br-1234", "virbr0", "vmnet8", "vEthernet (WSL)", "vEthernet (Default Switch)"} {
		if !isVirtualInterface(skip) {
			t.Errorf("expected virtual interface %q to be filtered", skip)
		}
	}
	for _, keep := range []string{"en0", "en1", "wlan0", "eth0", "Wi-Fi", "Ethernet", "utun0", "tailscale0", "wg0"} {
		if isVirtualInterface(keep) {
			t.Errorf("expected usable interface %q to be kept", keep)
		}
	}

	for _, bad := range []string{"127.0.0.1", "169.254.12.34", "fe80::1", "0.0.0.0", "224.0.0.251"} {
		if isUsableCandidateIP(net.ParseIP(bad)) {
			t.Errorf("expected IP %q to be rejected", bad)
		}
	}
	for _, good := range []string{"192.168.1.214", "10.0.0.5", "172.16.0.9", "100.64.0.12", "8.8.8.8", "2606:4700:4700::1111"} {
		if !isUsableCandidateIP(net.ParseIP(good)) {
			t.Errorf("expected IP %q to be accepted", good)
		}
	}

	// Smoke-check LocalLANIPs returns only usable private IPv4 addresses.
	for _, ipStr := range LocalLANIPs() {
		ip := net.ParseIP(ipStr)
		if ip == nil || ip.To4() == nil || !isPrivateIP(ipStr) {
			t.Errorf("LocalLANIPs returned non-private IPv4: %q", ipStr)
		}
	}
}

func TestSessionBuildAPIWithP2PRenomination(t *testing.T) {
	s := &Session{vs: videoState{W: 1920, H: 1080, FPS: 60, Kbps: 18000, MaxKbps: 60000}}
	if err := s.buildAPI(); err != nil {
		t.Fatalf("buildAPI failed: %v", err)
	}
	if s.api == nil {
		t.Fatal("buildAPI returned nil api")
	}
}

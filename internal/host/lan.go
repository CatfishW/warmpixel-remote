package host

import (
	"net"
	"strings"
)

// isVirtualInterface filters out local-only virtual bridges and Apple AWDL/ANPI
// interfaces that create dead ICE candidates and delay real LAN/WAN P2P checks.
// Real VPN interfaces (Tailscale, WireGuard, ZeroTier) are intentionally kept.
func isVirtualInterface(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range []string{
		"lo", "awdl", "llw", "anpi", "ap", "bridge", "gif", "stf",
		"docker", "veth", "br-", "virbr", "vmnet", "vboxnet", "podman", "cni", "flannel",
	} {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	// Windows Hyper-V / WSL virtual switches
	if strings.Contains(n, "vethernet") && (strings.Contains(n, "wsl") || strings.Contains(n, "default switch") || strings.Contains(n, "docker")) {
		return true
	}
	return false
}

// isUsableCandidateIP rejects loopback, link-local (169.254.x.x / fe80::),
// multicast, and unspecified addresses while keeping LAN RFC1918, CGNAT/Tailscale,
// and public unicast IPv4/IPv6 addresses.
func isUsableCandidateIP(ip net.IP) bool {
	if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	return true
}

// LocalLANIPs returns active private IPv4 addresses on non-virtual interfaces so
// native WebView shells can supplement mDNS (.local) host candidates on the same Wi-Fi.
func LocalLANIPs() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []string
	seen := map[string]bool{}
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		if isVirtualInterface(ifc.Name) {
			continue
		}
		addrs, err := ifc.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || !isUsableCandidateIP(ip4) {
				continue
			}
			// Keep RFC1918 private LAN + CGNAT/Tailscale (100.64.0.0/10)
			if !ip4.IsPrivate() && !(ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127) {
				continue
			}
			s := ip4.String()
			if !seen[s] {
				seen[s] = true
				out = append(out, s)
			}
		}
	}
	return out
}

func isPrivateIP(ipStr string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	if ip.IsPrivate() {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
		return true
	}
	return false
}

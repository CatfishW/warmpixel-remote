package host

import (
	"net"
	"strings"
)

// NIC describes a wake-capable interface reported to the rendezvous server.
type NIC struct {
	MAC   string `json:"mac"`
	Bcast string `json:"bcast"`
}

// localNICs lists physical-looking interfaces with an IPv4 address.
func localNICs() []NIC {
	var out []NIC
	ifs, _ := net.Interfaces()
	for _, ifc := range ifs {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 || len(ifc.HardwareAddr) != 6 {
			continue
		}
		n := strings.ToLower(ifc.Name)
		if strings.HasPrefix(n, "utun") || strings.HasPrefix(n, "docker") || strings.HasPrefix(n, "veth") || strings.HasPrefix(n, "br-") || strings.HasPrefix(n, "wg") || strings.HasPrefix(n, "awdl") || strings.HasPrefix(n, "llw") {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok || ipn.IP.To4() == nil || ipn.IP.IsLinkLocalUnicast() {
				continue
			}
			ip := ipn.IP.To4()
			b := make(net.IP, 4)
			for i := range b {
				b[i] = ip[i] | ^ipn.Mask[i]
			}
			out = append(out, NIC{MAC: ifc.HardwareAddr.String(), Bcast: b.String()})
			break
		}
	}
	return out
}

// sendMagic broadcasts Wake-on-LAN magic packets for the given NICs.
func sendMagic(nics []NIC) int {
	sent := 0
	for _, n := range nics {
		mac, err := net.ParseMAC(n.MAC)
		if err != nil || len(mac) != 6 {
			continue
		}
		pkt := make([]byte, 0, 102)
		for i := 0; i < 6; i++ {
			pkt = append(pkt, 0xff)
		}
		for i := 0; i < 16; i++ {
			pkt = append(pkt, mac...)
		}
		c, err := broadcastConn()
		if err != nil {
			continue
		}
		for _, dst := range []string{n.Bcast, "255.255.255.255"} {
			if dst == "" {
				continue
			}
			for _, port := range []int{9, 7} {
				if _, err := c.WriteTo(pkt, &net.UDPAddr{IP: net.ParseIP(dst), Port: port}); err == nil {
					sent++
				}
			}
		}
		c.Close()
	}
	return sent
}

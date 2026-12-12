package host

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type muxEntry struct {
	mux     ice.UDPMux
	port    int
	refs    int
	retired bool
}

// natManager owns a shared persistent ICE UDP mux (IPv4 + IPv6, 4 MB buffers)
// plus automatic router port mapping (NAT-PMP + UPnP IGD). When a router maps
// externalIP:extPort -> localPort, even controllers behind Symmetric NAT / 5G CGNAT
// achieve ~99% direct UDP P2P without TURN relay.
//
// Mux instances are reference-counted so network switches never close a UDP socket
// out from under active sessions; retired muxes close lazily when their last
// session releases its lease.
type natManager struct {
	mu       sync.Mutex
	cur      *muxEntry
	lanSig   string
	extIP    string
	extPort  int
	mapEntry *muxEntry
	lastMap  time.Time

	// Testable hooks (default to real implementations).
	lanIPsFn  func() []string
	newMuxFn  func(port int) (ice.UDPMux, error)
	mapUPnPFn func(ctx context.Context, localPort int) (string, int, bool)
	mapPMPFn  func(ctx context.Context, localPort int) (string, int, bool)
}

func (n *natManager) lanIPs() []string {
	if n.lanIPsFn != nil {
		return n.lanIPsFn()
	}
	return LocalLANIPs()
}

func (n *natManager) newMux(port int) (ice.UDPMux, error) {
	if n.newMuxFn != nil {
		return n.newMuxFn(port)
	}
	return ice.NewMultiUDPMuxFromPort(
		port,
		ice.UDPMuxFromPortWithInterfaceFilter(func(name string) bool { return !isVirtualInterface(name) }),
		ice.UDPMuxFromPortWithIPFilter(isUsableCandidateIP),
		ice.UDPMuxFromPortWithNetworks(ice.NetworkTypeUDP4, ice.NetworkTypeUDP6),
		ice.UDPMuxFromPortWithReadBufferSize(4<<20),
		ice.UDPMuxFromPortWithWriteBufferSize(4<<20),
	)
}

func (n *natManager) ensureLocked(ctx context.Context) (entry *muxEntry, extIP string, extPort int, startMapEntry *muxEntry, toClose ice.UDPMux) {
	sig := strings.Join(n.lanIPs(), ",")
	// Retire old UDPMux when the machine switches networks (e.g. Wi-Fi <-> Ethernet / 5G),
	// but NEVER close it while active sessions still hold a lease.
	if n.cur != nil && n.lanSig != sig && sig != "" {
		old := n.cur
		old.retired = true
		if old.refs == 0 {
			toClose = old.mux
		}
		n.cur = nil
		n.extIP = ""
		n.extPort = 0
		n.lastMap = time.Time{}
	}
	if n.cur == nil {
		for p := 47471; p <= 47499; p++ {
			m, err := n.newMux(p)
			if err == nil {
				n.cur = &muxEntry{mux: m, port: p}
				n.lanSig = sig
				break
			}
		}
	}
	entry = n.cur
	extIP, extPort = n.extIP, n.extPort
	needMap := entry != nil && entry.port > 0 && n.mapEntry != entry && (extIP == "" && n.lastMap.IsZero() || time.Since(n.lastMap) > 12*time.Minute)
	if needMap {
		n.mapEntry = entry
		startMapEntry = entry
	}
	return entry, extIP, extPort, startMapEntry, toClose
}

func (n *natManager) ensure(ctx context.Context) (ice.UDPMux, int, string, int) {
	n.mu.Lock()
	entry, extIP, extPort, startMapEntry, toClose := n.ensureLocked(ctx)
	var mux ice.UDPMux
	var port int
	if entry != nil {
		mux, port = entry.mux, entry.port
	}
	n.mu.Unlock()

	if toClose != nil {
		_ = toClose.Close()
	}
	if startMapEntry != nil {
		go n.refreshMapping(ctx, startMapEntry)
	}
	return mux, port, extIP, extPort
}

// acquireMapped returns a refcounted lease on the persistent UDPMux ONLY when
// UPnP / NAT-PMP port mapping actually succeeded. When unmapped, callers leave
// SetICEUDPMux unset so Pion ICE uses standard ephemeral outbound UDP sockets
// (avoiding fixed-port host/srflx splitting and Windows inbound firewall drops).
func (n *natManager) acquireMapped(ctx context.Context) (ice.UDPMux, string, int, func()) {
	n.mu.Lock()
	entry, extIP, extPort, startMapEntry, toClose := n.ensureLocked(ctx)
	var mux ice.UDPMux
	var release func()
	if entry != nil && entry.mux != nil && extIP != "" && extPort > 0 {
		entry.refs++
		mux = entry.mux
		var once sync.Once
		leased := entry
		release = func() {
			once.Do(func() {
				var closeMux ice.UDPMux
				n.mu.Lock()
				if leased.refs > 0 {
					leased.refs--
				}
				if leased.retired && leased.refs == 0 {
					closeMux = leased.mux
				}
				n.mu.Unlock()
				if closeMux != nil {
					_ = closeMux.Close()
				}
			})
		}
	} else {
		extIP, extPort = "", 0
	}
	n.mu.Unlock()

	if toClose != nil {
		_ = toClose.Close()
	}
	if startMapEntry != nil {
		go n.refreshMapping(ctx, startMapEntry)
	}
	return mux, extIP, extPort, release
}

func (n *natManager) mappedEndpoint() (string, int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.cur == nil {
		return "", 0
	}
	return n.extIP, n.extPort
}

func (n *natManager) refreshMapping(ctx context.Context, entry *muxEntry) {
	port := entry.port
	defer func() {
		n.mu.Lock()
		if n.mapEntry == entry {
			n.mapEntry = nil
		}
		n.mu.Unlock()
	}()
	mctx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()

	upnpFn := n.mapUPnPFn
	if upnpFn == nil {
		upnpFn = mapUPnP
	}
	pmpFn := n.mapPMPFn
	if pmpFn == nil {
		pmpFn = mapNATPMP
	}

	// Try UPnP IGD and NAT-PMP in parallel; first valid external IP:port wins.
	type res struct {
		ip   string
		port int
		via  string
	}
	ch := make(chan res, 2)
	go func() {
		if ip, p, ok := upnpFn(mctx, port); ok {
			ch <- res{ip, p, "UPnP"}
		} else {
			ch <- res{}
		}
	}()
	go func() {
		if ip, p, ok := pmpFn(mctx, port); ok {
			ch <- res{ip, p, "NAT-PMP"}
		} else {
			ch <- res{}
		}
	}()

	var got res
	for i := 0; i < 2; i++ {
		select {
		case r := <-ch:
			if r.ip != "" && r.port > 0 {
				got = r
				i = 2
			}
		case <-mctx.Done():
			i = 2
		}
	}
	n.mu.Lock()
	if n.cur == entry {
		n.lastMap = time.Now()
		if got.ip != "" && got.port > 0 {
			if n.extIP != got.ip || n.extPort != got.port {
				log.Printf("nat: %s mapped %s:%d -> :%d (direct P2P ready)", got.via, got.ip, got.port, port)
			}
			n.extIP = got.ip
			n.extPort = got.port
		}
	}
	n.mu.Unlock()
}

// ---- NAT-PMP (RFC 6886) ----

func candidateGateways() []string {
	ips := LocalLANIPs()
	var gws []string
	seen := map[string]bool{}
	for _, s := range ips {
		ip := net.ParseIP(s).To4()
		if ip == nil {
			continue
		}
		// Standard residential/office router gateway (.1 and .254 on the same /24).
		for _, last := range []byte{1, 254} {
			if ip[3] == last {
				continue
			}
			gw := fmt.Sprintf("%d.%d.%d.%d", ip[0], ip[1], ip[2], last)
			if !seen[gw] {
				seen[gw] = true
				gws = append(gws, gw)
			}
		}
	}
	return gws
}

func mapNATPMP(ctx context.Context, localPort int) (string, int, bool) {
	for _, gw := range candidateGateways() {
		if ctx.Err() != nil {
			return "", 0, false
		}
		ip, extPort, ok := natpmpOnce(ctx, gw, localPort)
		if ok {
			return ip, extPort, true
		}
	}
	return "", 0, false
}

func natpmpOnce(ctx context.Context, gw string, localPort int) (string, int, bool) {
	d := net.Dialer{Timeout: 450 * time.Millisecond}
	c, err := d.DialContext(ctx, "udp4", net.JoinHostPort(gw, "5351"))
	if err != nil {
		return "", 0, false
	}
	defer c.Close()
	deadline := time.Now().Add(700 * time.Millisecond)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	_ = c.SetDeadline(deadline)

	// 1) Request external IP (version=0, opcode=0)
	if _, err := c.Write([]byte{0, 0}); err != nil {
		return "", 0, false
	}
	var buf [32]byte
	n, err := c.Read(buf[:])
	if err != nil || n < 12 || buf[1] != 128 || binary.BigEndian.Uint16(buf[2:4]) != 0 {
		return "", 0, false
	}
	extIP := net.IPv4(buf[8], buf[9], buf[10], buf[11])
	if extIP.IsPrivate() || extIP.IsLoopback() || extIP.IsUnspecified() {
		return "", 0, false
	}

	// 2) Map UDP port (version=0, opcode=1, lifetime=1800s)
	var req [12]byte
	req[0] = 0
	req[1] = 1 // UDP
	binary.BigEndian.PutUint16(req[4:6], uint16(localPort))
	binary.BigEndian.PutUint16(req[6:8], uint16(localPort))
	binary.BigEndian.PutUint32(req[8:12], 1800)
	if _, err := c.Write(req[:]); err != nil {
		return "", 0, false
	}
	n, err = c.Read(buf[:])
	if err != nil || n < 16 || buf[1] != 129 || binary.BigEndian.Uint16(buf[2:4]) != 0 {
		return "", 0, false
	}
	extPort := int(binary.BigEndian.Uint16(buf[10:12]))
	if extPort <= 0 {
		return "", 0, false
	}
	return extIP.String(), extPort, true
}

// ---- UPnP IGD (SSDP M-SEARCH + SOAP AddPortMapping) ----

var (
	reSSDPLoc  = regexp.MustCompile(`(?im)^LOCATION:\s*(\S+)`)
	reCtrlURL  = regexp.MustCompile(`(?is)<serviceType>urn:schemas-upnp-org:service:(WANIPConnection:[12]|WANPPPConnection:1)</serviceType>.*?<controlURL>([^<]+)</controlURL>`)
	reExtIPTag = regexp.MustCompile(`(?is)<NewExternalIPAddress>([^<]+)</NewExternalIPAddress>`)
)

func mapUPnP(ctx context.Context, localPort int) (string, int, bool) {
	pc, err := net.ListenPacket("udp4", ":0")
	if err != nil {
		return "", 0, false
	}
	defer pc.Close()
	dst, err := net.ResolveUDPAddr("udp4", "239.255.255.250:1900")
	if err != nil {
		return "", 0, false
	}
	search := "M-SEARCH * HTTP/1.1\r\n" +
		"HOST: 239.255.255.250:1900\r\n" +
		"MAN: \"ssdp:discover\"\r\n" +
		"MX: 1\r\n" +
		"ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n"
	_, _ = pc.WriteTo([]byte(search), dst)

	dl := time.Now().Add(1200 * time.Millisecond)
	if d, ok := ctx.Deadline(); ok && d.Before(dl) {
		dl = d
	}
	_ = pc.SetReadDeadline(dl)

	var loc string
	buf := make([]byte, 4096)
	for {
		n, _, err := pc.ReadFrom(buf)
		if err != nil {
			break
		}
		if m := reSSDPLoc.FindSubmatch(buf[:n]); len(m) == 2 {
			loc = strings.TrimSpace(string(m[1]))
			break
		}
	}
	if loc == "" {
		return "", 0, false
	}

	ctrlURL, svcType, lanIP, ok := upnpInspectIGD(ctx, loc)
	if !ok {
		return "", 0, false
	}
	extIP := upnpGetExternalIP(ctx, ctrlURL, svcType)
	if extIP == "" {
		return "", 0, false
	}
	ip := net.ParseIP(extIP).To4()
	if ip == nil || ip.IsPrivate() || ip.IsLoopback() || ip.IsUnspecified() {
		return "", 0, false
	}
	if !upnpAddPortMapping(ctx, ctrlURL, svcType, lanIP, localPort, localPort) {
		return "", 0, false
	}
	return ip.String(), localPort, true
}

func parseUPnPControlURL(descURL string, xmlBody []byte) (string, string, bool) {
	m := reCtrlURL.FindSubmatch(xmlBody)
	if len(m) != 3 {
		return "", "", false
	}
	svcType := "urn:schemas-upnp-org:service:" + strings.TrimSpace(string(m[1]))
	rel := strings.TrimSpace(string(m[2]))
	base, err := url.Parse(descURL)
	if err != nil {
		return "", "", false
	}
	u, err := base.Parse(rel)
	if err != nil {
		return "", "", false
	}
	return u.String(), svcType, true
}

func upnpInspectIGD(ctx context.Context, descURL string) (ctrlURL, svcType, lanIP string, ok bool) {
	u, err := url.Parse(descURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "", "", "", false
	}
	// Discover our local LAN IP facing this gateway via UDP route lookup (no packet sent).
	if rc, err := net.DialTimeout("udp4", u.Host, 300*time.Millisecond); err == nil {
		if la, ok := rc.LocalAddr().(*net.UDPAddr); ok && la.IP.To4() != nil {
			lanIP = la.IP.To4().String()
		}
		rc.Close()
	}
	if lanIP == "" {
		if ips := LocalLANIPs(); len(ips) > 0 {
			lanIP = ips[0]
		}
	}
	if lanIP == "" {
		return "", "", "", false
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, descURL, nil)
	if err != nil {
		return "", "", "", false
	}
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return "", "", "", false
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	if err != nil {
		return "", "", "", false
	}
	ctrlURL, svcType, ok = parseUPnPControlURL(descURL, body)
	return ctrlURL, svcType, lanIP, ok
}

func upnpSOAP(ctx context.Context, ctrlURL, svcType, action, innerXML string) ([]byte, bool) {
	env := fmt.Sprintf(
		`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:%s xmlns:u="%s">%s</u:%s></s:Body></s:Envelope>`,
		action, svcType, innerXML, action,
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ctrlURL, bytes.NewBufferString(env))
	if err != nil {
		return nil, false
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("SOAPAction", fmt.Sprintf(`"%s#%s"`, svcType, action))
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
	return body, resp.StatusCode == http.StatusOK
}

func upnpGetExternalIP(ctx context.Context, ctrlURL, svcType string) string {
	body, ok := upnpSOAP(ctx, ctrlURL, svcType, "GetExternalIPAddress", "")
	if !ok {
		return ""
	}
	m := reExtIPTag.FindSubmatch(body)
	if len(m) != 2 {
		return ""
	}
	return strings.TrimSpace(string(m[1]))
}

func upnpAddPortMapping(ctx context.Context, ctrlURL, svcType, lanIP string, extPort, intPort int) bool {
	inner := fmt.Sprintf(
		`<NewRemoteHost></NewRemoteHost><NewExternalPort>%d</NewExternalPort><NewProtocol>UDP</NewProtocol><NewInternalPort>%d</NewInternalPort><NewInternalClient>%s</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>Warmpixel Remote P2P</NewPortMappingDescription><NewLeaseDuration>1800</NewLeaseDuration>`,
		extPort, intPort, lanIP,
	)
	_, ok := upnpSOAP(ctx, ctrlURL, svcType, "AddPortMapping", inner)
	return ok
}

// ---- Symmetric NAT / CGNAT Port-Stride Predictor ----

// natPuncher observes incoming remote srflx ICE candidates and synthesizes
// predicted UDP ports when a peer sits behind Symmetric NAT or sequential CGNAT,
// allowing Pion's ICE agent to punch directly through without waiting for TURN.
type natPuncher struct {
	mu       sync.Mutex
	byIP     map[string][]int
	injected map[string]bool
	template map[string]webrtc.ICECandidateInit
}

func newNATPuncher() *natPuncher {
	return &natPuncher{
		byIP:     map[string][]int{},
		injected: map[string]bool{},
		template: map[string]webrtc.ICECandidateInit{},
	}
}

func parseSrflxUDP(cand string) (ip string, port int, ok bool) {
	parts := strings.Fields(cand)
	if len(parts) < 8 || strings.ToLower(parts[2]) != "udp" || parts[6] != "typ" || parts[7] != "srflx" {
		return "", 0, false
	}
	parsed := net.ParseIP(parts[4])
	if parsed == nil || parsed.To4() == nil {
		return "", 0, false
	}
	p, err := strconv.Atoi(parts[5])
	if err != nil || p < 1024 || p > 65535 {
		return "", 0, false
	}
	return parsed.To4().String(), p, true
}

func buildPredictedCandidate(tmpl webrtc.ICECandidateInit, ip string, port int, idx int) webrtc.ICECandidateInit {
	parts := strings.Fields(tmpl.Candidate)
	if len(parts) < 8 {
		return webrtc.ICECandidateInit{}
	}
	next := append([]string(nil), parts...)
	next[0] = fmt.Sprintf("candidate:pred%d", idx)
	next[3] = strconv.Itoa(1686052600 - idx) // srflx priority
	next[4] = ip
	next[5] = strconv.Itoa(port)
	out := tmpl
	out.Candidate = strings.Join(next, " ")
	return out
}

// observe records a remote candidate and immediately returns predicted candidates
// whenever Symmetric NAT (2+ distinct ports on the same public IP) is detected.
func (p *natPuncher) observe(c webrtc.ICECandidateInit) []webrtc.ICECandidateInit {
	ip, port, ok := parseSrflxUDP(c.Candidate)
	if !ok {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.template[ip] = c
	p.injected[fmt.Sprintf("%s:%d", ip, port)] = true
	ports := p.byIP[ip]
	for _, existing := range ports {
		if existing == port {
			return nil
		}
	}
	ports = append(ports, port)
	p.byIP[ip] = ports
	if len(ports) < 2 {
		return nil
	}
	// Symmetric NAT detected! Predict next sequential/strided ports immediately.
	return p.predictLocked(ip, ports, true)
}

// delayedFan generates a small tight fan of sequential ports for single-srflx peers
// if direct P2P has not connected yet (catches Symmetric NATs that only finished 1 STUN server).
func (p *natPuncher) delayedFan() []webrtc.ICECandidateInit {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []webrtc.ICECandidateInit
	for ip, ports := range p.byIP {
		if len(ports) == 1 {
			out = append(out, p.predictLocked(ip, ports, false)...)
		}
	}
	return out
}

func (p *natPuncher) predictLocked(ip string, ports []int, symmetric bool) []webrtc.ICECandidateInit {
	tmpl, ok := p.template[ip]
	if !ok {
		return nil
	}
	minP, maxP := ports[0], ports[0]
	for _, v := range ports[1:] {
		if v < minP {
			minP = v
		}
		if v > maxP {
			maxP = v
		}
	}
	var guesses []int
	if symmetric {
		stride := ports[len(ports)-1] - ports[len(ports)-2]
		if stride == 0 || stride > 32 || stride < -32 {
			stride = 1
		}
		for k := 1; k <= 4; k++ {
			guesses = append(guesses, ports[len(ports)-1]+stride*k)
		}
		for _, off := range []int{1, 2, 3, 4, 5, 6, 8, -1, -2} {
			guesses = append(guesses, maxP+off)
		}
		guesses = append(guesses, minP-1, minP-2)
	} else {
		for _, off := range []int{1, 2, 3, 4, -1, -2} {
			guesses = append(guesses, maxP+off)
		}
	}

	var out []webrtc.ICECandidateInit
	idx := len(p.injected)
	for _, g := range guesses {
		if g < 1024 || g > 65535 || len(out) >= 12 {
			continue
		}
		key := fmt.Sprintf("%s:%d", ip, g)
		if p.injected[key] {
			continue
		}
		p.injected[key] = true
		idx++
		cand := buildPredictedCandidate(tmpl, ip, g, idx)
		if cand.Candidate != "" {
			out = append(out, cand)
		}
	}
	return out
}

// buildMappedCandidate creates a high-priority srflx candidate advertising our
// UPnP/NAT-PMP router-mapped public IP:port.
func buildMappedCandidate(extIP string, extPort int, sdpMid string) json.RawMessage {
	if extIP == "" || extPort <= 0 {
		return nil
	}
	if sdpMid == "" {
		sdpMid = "0"
	}
	idx := uint16(0)
	ci := webrtc.ICECandidateInit{
		Candidate:     fmt.Sprintf("candidate:upnp0 1 udp 1694498815 %s %d typ srflx raddr 0.0.0.0 rport 0", extIP, extPort),
		SDPMid:        &sdpMid,
		SDPMLineIndex: &idx,
	}
	b, _ := json.Marshal(ci)
	return b
}

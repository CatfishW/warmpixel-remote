package signal

import (
	"errors"
	"hash/maphash"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/pion/turn/v4"
	"golang.org/x/time/rate"
)

// Fixed-size, keyed limiter buckets keep admission memory bounded even under
// churn from many addresses. Independent sources normally use different buckets.
type sourceLimits struct {
	seed    maphash.Seed
	buckets [1024]*rate.Limiter
}

func newSourceLimits(r rate.Limit, burst int) *sourceLimits {
	s := &sourceLimits{seed: maphash.MakeSeed()}
	for i := range s.buckets {
		s.buckets[i] = rate.NewLimiter(r, burst)
	}
	return s
}
func (s *sourceLimits) allow(ip string) bool {
	return s.buckets[maphash.String(s.seed, ip)%uint64(len(s.buckets))].Allow()
}
func addrIP(a net.Addr) string {
	switch v := a.(type) {
	case *net.UDPAddr:
		return v.IP.String()
	case *net.TCPAddr:
		return v.IP.String()
	}
	h, _, _ := net.SplitHostPort(a.String())
	return h
}

var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func publicRelayPeer(ip net.IP) bool {
	a, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	a = a.Unmap()
	if !a.Is4() || !a.IsGlobalUnicast() || a.IsPrivate() {
		return false
	}
	for _, r := range reserved {
		if r.Contains(a) {
			return false
		}
	}
	return true
}

type allocationSlot struct {
	ip, user string
	pending  time.Time
}
type relayQuota struct {
	mu    sync.Mutex
	slots map[string]allocationSlot
	limit int
}

func (q *relayQuota) admit(user, _ string, src net.Addr) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	now := time.Now()
	ip := addrIP(src)
	// Include the transport so simultaneous UDP and TCP source ports can coincide.
	key := src.Network() + "|" + src.String()
	nIP, nUser := 0, 0
	for k, s := range q.slots {
		if !s.pending.IsZero() && now.Sub(s.pending) > 10*time.Second {
			delete(q.slots, k)
			continue
		}
		if k == key {
			return false
		}
		if s.ip == ip {
			nIP++
		}
		if s.user == user {
			nUser++
		}
	}
	if len(q.slots) >= q.limit || nIP >= 24 || nUser >= 8 {
		return false
	}
	q.slots[key] = allocationSlot{ip, user, now}
	return true
}
func (q *relayQuota) created(src, _ net.Addr, _, user, _ string, _ net.Addr, _ int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.slots[src.Network()+"|"+src.String()] = allocationSlot{ip: addrIP(src), user: user}
}
func (q *relayQuota) deleted(src, _ net.Addr, _, _, _ string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.slots, src.Network()+"|"+src.String())
}

type mediaGenerator struct {
	*turn.RelayAddressGeneratorPortRange
}

func (g mediaGenerator) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	if port != 0 && (port < int(g.MinPort) || port > int(g.MaxPort)) {
		return nil, nil, errors.New("relay port outside configured pool")
	}
	pc, a, err := g.RelayAddressGeneratorPortRange.AllocatePacketConn(network, port)
	if err != nil {
		return nil, nil, err
	}
	if uc, ok := pc.(*net.UDPConn); ok {
		_ = uc.SetReadBuffer(8 << 20)
		_ = uc.SetWriteBuffer(8 << 20)
	}
	return &mediaSocket{PacketConn: pc, self: g.RelayAddress, min: int(g.MinPort), max: int(g.MaxPort)}, a, nil
}

type mediaSocket struct {
	net.PacketConn
	self     net.IP
	min, max int
}

func (c *mediaSocket) WriteTo(p []byte, dest net.Addr) (int, error) {
	peer, ok := dest.(*net.UDPAddr)
	// TURN permissions are per IP. Narrow same-node hairpin traffic to media
	// ports and keep service ports outside the relay's destination set.
	if !ok || peer.Port < 1024 || !publicRelayPeer(peer.IP) || (peer.IP.Equal(c.self) && (peer.Port < c.min || peer.Port > c.max)) {
		return 0, errors.New("relay destination denied")
	}
	// Same-node relay-to-relay traffic hairpins directly over loopback so nodes
	// behind residential NAT never depend on router NAT hairpinning and save a hop.
	if peer.IP.Equal(c.self) && peer.Port >= c.min && peer.Port <= c.max {
		return c.PacketConn.WriteTo(p, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: peer.Port})
	}
	return c.PacketConn.WriteTo(p, dest)
}

func (c *mediaSocket) ReadFrom(p []byte) (int, net.Addr, error) {
	n, src, err := c.PacketConn.ReadFrom(p)
	if err == nil {
		if u, ok := src.(*net.UDPAddr); ok && u.IP.IsLoopback() && u.Port >= c.min && u.Port <= c.max {
			src = &net.UDPAddr{IP: c.self, Port: u.Port}
		}
	}
	return n, src, err
}

type turnIngress struct {
	net.PacketConn
	perIP  *sourceLimits
	global *rate.Limiter
}

func (c *turnIngress) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, a, e := c.PacketConn.ReadFrom(p)
		if e != nil {
			return n, a, e
		}
		// ChannelData and Send indications are the authenticated media path.
		// Control request class has the STUN C0/C1 bits clear.
		if n >= 20 && p[0]&0xc1 == 0 && p[1]&0x10 == 0 {
			if !c.global.Allow() || !c.perIP.allow(addrIP(a)) {
				continue
			}
		}
		return n, a, nil
	}
}

type turnListener struct {
	net.Listener
	mu    sync.Mutex
	perIP map[string]int
	total int
}
type turnConn struct {
	net.Conn
	release func()
	once    sync.Once
	first   bool
}

func (c *turnConn) Close() error { err := c.Conn.Close(); c.once.Do(c.release); return err }
func (c *turnConn) Read(p []byte) (int, error) {
	wait := 11 * time.Minute
	if !c.first {
		wait = 12 * time.Second
		c.first = true
	}
	_ = c.SetReadDeadline(time.Now().Add(wait))
	return c.Conn.Read(p)
}
func (l *turnListener) Accept() (net.Conn, error) {
	for {
		c, e := l.Listener.Accept()
		if e != nil {
			return nil, e
		}
		if tc, ok := c.(*net.TCPConn); ok {
			_ = tc.SetNoDelay(true)
			_ = tc.SetReadBuffer(4 << 20)
			_ = tc.SetWriteBuffer(4 << 20)
		}
		ip := addrIP(c.RemoteAddr())
		l.mu.Lock()
		if l.total >= 512 || l.perIP[ip] >= 32 {
			l.mu.Unlock()
			c.Close()
			continue
		}
		l.total++
		l.perIP[ip]++
		l.mu.Unlock()
		return &turnConn{Conn: c, release: func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.total--
			l.perIP[ip]--
			if l.perIP[ip] == 0 {
				delete(l.perIP, ip)
			}
		}}, nil
	}
}

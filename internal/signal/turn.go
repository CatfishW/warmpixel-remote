package signal

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"log"
	"net"
	"strconv"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v4"
	"golang.org/x/time/rate"
)

// TurnCredentials returns TURN REST API (coturn-compatible) credentials.
func TurnCredentials(secret, user string, ttl time.Duration) (string, string) {
	username := strconv.FormatInt(time.Now().Add(ttl).Unix(), 10) + ":" + user
	m := hmac.New(sha1.New, []byte(secret))
	m.Write([]byte(username))
	return username, base64.StdEncoding.EncodeToString(m.Sum(nil))
}

type TurnConfig struct {
	Listen   string // e.g. ":3478" (UDP and TCP)
	PublicIP string // address advertised in relay candidates
	MinPort  uint16
	MaxPort  uint16
	Secret   string
	Realm    string
}

// StartTURN runs an embedded TURN server (UDP + TCP) using REST credentials.
func StartTURN(c TurnConfig) (*turn.Server, error) {
	ip := net.ParseIP(c.PublicIP)
	if ip == nil {
		return nil, fmt.Errorf("turn: bad public ip %q", c.PublicIP)
	}
	if len(c.Secret) < 16 || c.MinPort == 0 || c.MaxPort < c.MinPort || c.MaxPort == 65535 {
		return nil, fmt.Errorf("turn: invalid shared secret or port range")
	}
	udp, err := net.ListenPacket("udp4", c.Listen)
	if err != nil {
		return nil, err
	}
	if uc, ok := udp.(*net.UDPConn); ok {
		_ = uc.SetReadBuffer(8 << 20)
		_ = uc.SetWriteBuffer(8 << 20)
	}
	tcp, err := net.Listen("tcp4", c.Listen)
	if err != nil {
		udp.Close()
		return nil, err
	}
	gen := func() turn.RelayAddressGenerator {
		return mediaGenerator{&turn.RelayAddressGeneratorPortRange{RelayAddress: ip, Address: "0.0.0.0", MinPort: c.MinPort, MaxPort: c.MaxPort}}
	}
	lf := logging.NewDefaultLoggerFactory()
	lf.DefaultLogLevel = logging.LogLevelWarn
	realm := c.Realm
	if realm == "" {
		realm = "warmpixel"
	}
	q := &relayQuota{slots: make(map[string]allocationSlot), limit: min(160, int(c.MaxPort)-int(c.MinPort)+1)}
	permission := func(_ net.Addr, peer net.IP) bool { return publicRelayPeer(peer) }
	input := &turnIngress{udp, newSourceLimits(80, 160), rate.NewLimiter(3000, 6000)}
	listener := &turnListener{Listener: tcp, perIP: make(map[string]int)}
	s, err := turn.NewServer(turn.ServerConfig{
		Realm:        realm,
		QuotaHandler: q.admit, EventHandler: turn.EventHandler{OnAllocationCreated: q.created, OnAllocationDeleted: q.deleted},
		AuthHandler:       turn.LongTermTURNRESTAuthHandler(c.Secret, lf.NewLogger("turn")),
		LoggerFactory:     lf,
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: input, RelayAddressGenerator: gen(), PermissionHandler: permission}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: listener, RelayAddressGenerator: gen(), PermissionHandler: permission}},
	})
	if err != nil {
		udp.Close()
		tcp.Close()
		return nil, err
	}
	log.Printf("turn: listening %s (udp+tcp), relay %s ports %d-%d", c.Listen, c.PublicIP, c.MinPort, c.MaxPort)
	return s, nil
}

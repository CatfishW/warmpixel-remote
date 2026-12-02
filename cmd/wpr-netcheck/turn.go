package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"net"
	"strconv"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v4"
)

// turnCheck allocates a relay, then sends a datagram from a second local socket
// to the relayed address and waits for it to come back through the allocation.
func turnCheck(server, secret string) error {
	user := strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10) + ":netcheck"
	m := hmac.New(sha1.New, []byte(secret))
	m.Write([]byte(user))
	pass := base64.StdEncoding.EncodeToString(m.Sum(nil))
	conn, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		return err
	}
	defer conn.Close()
	c, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: server, TURNServerAddr: server, Conn: conn, Username: user, Password: pass, Realm: "warmpixel", LoggerFactory: logging.NewDefaultLoggerFactory()})
	if err != nil {
		return err
	}
	defer c.Close()
	if err := c.Listen(); err != nil {
		return err
	}
	t0 := time.Now()
	relay, err := c.Allocate()
	if err != nil {
		return fmt.Errorf("allocate: %w", err)
	}
	defer relay.Close()
	allocMs := time.Since(t0)
	mapped, err := c.SendBindingRequest()
	if err != nil {
		return err
	}
	// second socket = "peer"
	peer, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		return err
	}
	defer peer.Close()
	peerPub := &net.UDPAddr{IP: mapped.(*net.UDPAddr).IP, Port: peer.LocalAddr().(*net.UDPAddr).Port}
	// permission: relay -> peer (also opens the path peer -> relay for that IP)
	relay.WriteTo([]byte("hi"), peerPub)
	time.Sleep(300 * time.Millisecond)
	if _, err := peer.WriteTo([]byte("ping-through-relay"), relay.LocalAddr()); err != nil {
		return err
	}
	relay.SetReadDeadline(time.Now().Add(3 * time.Second))
	buf := make([]byte, 1500)
	n, from, err := relay.ReadFrom(buf)
	if err != nil {
		return fmt.Errorf("relay port %s not reachable from outside (%v)", relay.LocalAddr(), err)
	}
	fmt.Printf("%-24s TURN ok: allocate %s, relay %s, got %q from %s\n", server, allocMs.Round(time.Millisecond), relay.LocalAddr(), buf[:n], from)
	return nil
}

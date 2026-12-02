package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
	"github.com/coder/websocket"
	"github.com/pion/logging"
	"github.com/pion/turn/v4"
)

// Check the advertised relays with normal controller credentials. A nonce
// traverses two independently allocated relay sockets in each transport mode.
func regions(base string) error {
	endpoint, e := secureurl.Signaling(base)
	if e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	ws, _, e := websocket.Dial(ctx, endpoint, nil)
	if e != nil {
		return e
	}
	defer ws.CloseNow()
	if e = ws.Write(ctx, websocket.MessageText, []byte(`{"t":"ctl","name":"Relay health check","os":"diagnostic"}`)); e != nil {
		return e
	}
	_, data, e := ws.Read(ctx)
	if e != nil {
		return e
	}
	var welcome struct {
		ICE []struct {
			URLs                        []string
			Username, Credential, Relay string
		}
	}
	if e = json.Unmarshal(data, &welcome); e != nil {
		return e
	}
	n := 0
	for _, s := range welcome.ICE {
		for _, u := range s.URLs {
			if !strings.HasPrefix(u, "turn:") {
				continue
			}
			endpoint, query, _ := strings.Cut(strings.TrimPrefix(u, "turn:"), "?")
			transport := "udp"
			if strings.Contains(query, "transport=tcp") {
				transport = "tcp"
			}
			start := time.Now()
			if e = pairCheck(endpoint, transport, s.Username, s.Credential); e != nil {
				return fmt.Errorf("%s %s: %w", s.Relay, transport, e)
			}
			fmt.Printf("%s %s verified (%d ms, pair setup and payload)\n", s.Relay, transport, time.Since(start).Milliseconds())
			n++
		}
	}
	if n == 0 {
		return fmt.Errorf("no relay advertised")
	}
	return nil
}

func pairCheck(server, transport, user, pass string) error {
	var peers [2]net.PacketConn
	for i := range peers {
		var socket net.PacketConn
		var e error
		if transport == "tcp" {
			conn, err := net.DialTimeout("tcp4", server, 6*time.Second)
			if err != nil {
				return err
			}
			socket = turn.NewSTUNConn(conn)
		} else {
			socket, e = net.ListenPacket("udp4", "0.0.0.0:0")
			if e != nil {
				return e
			}
		}
		defer socket.Close()
		client, e := turn.NewClient(&turn.ClientConfig{TURNServerAddr: server, STUNServerAddr: server, Conn: socket, Username: user, Password: pass, Realm: "warmpixel", LoggerFactory: logging.NewDefaultLoggerFactory()})
		if e != nil {
			return e
		}
		defer client.Close()
		if e = client.Listen(); e != nil {
			return e
		}
		peers[i], e = client.Allocate()
		if e != nil {
			return e
		}
		defer peers[i].Close()
	}
	token := make([]byte, 32)
	if _, e := rand.Read(token); e != nil {
		return e
	}
	for i, p := range peers {
		if _, e := p.WriteTo([]byte{0}, peers[1-i].LocalAddr()); e != nil {
			return e
		}
	}
	buf := make([]byte, 128)
	for attempt := 0; attempt < 4; attempt++ {
		if _, e := peers[0].WriteTo(token, peers[1].LocalAddr()); e != nil {
			return e
		}
		peers[1].SetReadDeadline(time.Now().Add(time.Second))
		for {
			n, from, e := peers[1].ReadFrom(buf)
			if e != nil {
				break
			}
			if from.String() == peers[0].LocalAddr().String() && bytes.Equal(buf[:n], token) {
				return nil
			}
		}
	}
	return fmt.Errorf("relay data timed out")
}

package host

import (
	"log"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// Port mapping (端口映射): the controller opens a data channel labelled
// "tcp:<host>:<port>"; the host dials that address on its side and pipes bytes.
// Allowed only for authenticated, non-view-only sessions with AllowTunnel on.

const tunnelHighWater = 4 << 20

func (s *Session) onDataChannel(dc *webrtc.DataChannel) {
	label := dc.Label()
	if !strings.HasPrefix(label, "tcp:") {
		return
	}
	st := s.a.Cfg.Get()
	if st.DisableTunnel || s.caps.View || s.kind == "ask" {
		dc.Close()
		return
	}
	target := strings.TrimPrefix(label, "tcp:")
	if _, _, err := net.SplitHostPort(target); err != nil {
		dc.Close()
		return
	}
	// Buffer inbound bytes from the start: the controller may send before our dial completes.
	inbound := make(chan []byte, 4096)
	var closed sync.Once
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if m.IsString {
			return
		}
		select {
		case inbound <- append([]byte(nil), m.Data...):
		default: // controller ignored backpressure; drop the tunnel rather than buffer unboundedly
			dc.Close()
		}
	})
	dc.OnOpen(func() {
		conn, err := net.DialTimeout("tcp", target, 6*time.Second)
		if err != nil {
			log.Printf("session %s: tunnel %s: %v", s.id[:8], target, err)
			dc.SendText("err:" + err.Error())
			dc.Close()
			return
		}
		if tc, ok := conn.(*net.TCPConn); ok {
			tc.SetNoDelay(true)
		}
		log.Printf("session %s: tunnel -> %s", s.id[:8], target)
		pipeChannel(dc, conn, inbound, &closed, s.done)
	})
}

// pipeChannel copies between a data channel and a stream with backpressure.
func pipeChannel(dc *webrtc.DataChannel, conn net.Conn, inbound <-chan []byte, once *sync.Once, done <-chan struct{}) {
	quit := make(chan struct{})
	closeBoth := func() {
		once.Do(func() {
			close(quit)
			conn.Close()
			dc.Close()
		})
	}
	go func() { // controller -> target
		for {
			select {
			case b := <-inbound:
				if _, err := conn.Write(b); err != nil {
					closeBoth()
					return
				}
			case <-quit:
				return
			case <-done:
				closeBoth()
				return
			}
		}
	}()
	dc.OnClose(closeBoth)
	low := make(chan struct{}, 1)
	dc.SetBufferedAmountLowThreshold(tunnelHighWater / 4)
	dc.OnBufferedAmountLow(func() {
		select {
		case low <- struct{}{}:
		default:
		}
	})
	go func() {
		defer closeBoth()
		buf := make([]byte, 60<<10)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				for dc.BufferedAmount() > tunnelHighWater {
					select {
					case <-low:
					case <-time.After(time.Second):
					case <-done:
						return
					}
				}
				if dc.Send(append([]byte(nil), buf[:n]...)) != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
}

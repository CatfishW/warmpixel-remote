// Package ctl is a Go controller: it authenticates to a host with the same
// PAKE + fingerprint binding as the web client and opens a WebRTC connection
// used for port mapping (端口映射) and scripting.
package ctl

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
	"io"
	"net/http"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"

	"github.com/CatfishW/warmpixel-remote/internal/pake"
)

type Options struct {
	Server   string // https://remote.warmpix.com
	HostID   string // 9-digit device code
	Password string // temporary code or permanent password
	Name     string
	Mode     string // "tunnel" | "terminal"
	// Pairing saved by the desktop app ("remember this device"): connect without a password.
	PairID, PairSecret string
}

type Client struct {
	ws     *websocket.Conn
	pc     *webrtc.PeerConnection
	hostID string
	sid    string
	isk    []byte
	mu     sync.Mutex
	closed bool
	chans  map[uint16]*webrtc.DataChannel // pre-negotiated: 0 ctl, 1 in, 2 key, 3 file, 4 term, 5 cur
}

// Channel returns one of the host's pre-negotiated data channels (0 ctl, 4 term, ...).
func (c *Client) Channel(id uint16) *webrtc.DataChannel { return c.chans[id] }

var tempRe = regexp.MustCompile(`^[0-9A-Za-z]{6}$`)

type envelope struct {
	T    string             `json:"t"`
	From string             `json:"from"`
	Code string             `json:"code"`
	To   string             `json:"to"`
	ICE  []webrtc.ICEServer `json:"ice"`
	Body json.RawMessage    `json:"body"`
}

type authOffer struct {
	Kind string `json:"kind"`
	Y    string `json:"y"`
	Tag  string `json:"tag,omitempty"`
}

type msg struct {
	K      string          `json:"k"`
	S      string          `json:"s"`
	Auth   []authOffer     `json:"auth,omitempty"`
	SDP    string          `json:"sdp,omitempty"`
	MAC    string          `json:"mac,omitempty"`
	C      json.RawMessage `json:"c,omitempty"`
	Reason string          `json:"reason,omitempty"`
}

// Dial authenticates to the host and returns once the WebRTC connection is up.
func Dial(ctx context.Context, o Options) (*Client, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	endpoint, err := secureurl.Signaling(o.Server)
	if err != nil {
		return nil, err
	}
	ws, _, err := websocket.Dial(ctx, endpoint, &websocket.DialOptions{HTTPClient: &http.Client{CheckRedirect: secureurl.Redirect}})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(1 << 20)
	c := &Client{ws: ws, hostID: strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, o.HostID)}
	send := func(v any) error {
		b, _ := json.Marshal(v)
		return ws.Write(ctx, websocket.MessageText, b)
	}
	if o.Name == "" {
		o.Name = "wpr-cli"
	}
	if err := send(map[string]any{"t": "ctl", "name": o.Name, "os": runtime.GOOS}); err != nil {
		ws.CloseNow()
		return nil, err
	}
	var ice []webrtc.ICEServer
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			ws.CloseNow()
			return nil, err
		}
		var e envelope
		if json.Unmarshal(data, &e) == nil && e.T == "welcome" {
			ice = e.ICE
			break
		}
	}

	sidRaw := make([]byte, 16)
	rand.Read(sidRaw)
	c.sid = hex.EncodeToString(sidRaw)
	ci := []byte("wpr1|" + c.hostID)
	parties := map[string]*pake.Party{}
	var auth []authOffer
	add := func(kind, prs string) {
		p, err := pake.New([]byte(prs), ci, sidRaw)
		if err == nil {
			parties[kind] = p
			auth = append(auth, authOffer{Kind: kind, Y: base64.StdEncoding.EncodeToString(p.Share)})
		}
	}
	if o.PairID != "" && o.PairSecret != "" {
		add("pair:"+o.PairID, o.PairSecret)
	}
	pw := strings.TrimSpace(o.Password)
	if tempRe.MatchString(pw) {
		add("temp", strings.ToUpper(pw))
	}
	if pw != "" {
		add("perm", pw)
	} else if o.PairID == "" {
		add("ask", "")
	}
	mode := o.Mode
	if mode == "" {
		mode = "tunnel"
	}
	toHost := func(m any) error { return send(map[string]any{"t": "to", "to": c.hostID, "body": m}) }
	if err := toHost(map[string]any{"k": "knock", "s": c.sid, "name": o.Name, "os": runtime.GOOS, "auth": auth,
		"caps": map[string]any{"codecs": []string{"H264"}, "mode": mode}}); err != nil {
		ws.CloseNow()
		return nil, err
	}

	connected := make(chan error, 1)
	var pending []webrtc.ICECandidateInit
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			c.Close()
			return nil, err
		}
		var e envelope
		if json.Unmarshal(data, &e) != nil {
			continue
		}
		if e.T == "err" && e.Code == "offline" {
			c.Close()
			return nil, errors.New("host is offline")
		}
		if e.T != "from" || e.From != c.hostID {
			continue
		}
		var m msg
		if json.Unmarshal(e.Body, &m) != nil || m.S != c.sid {
			continue
		}
		switch m.K {
		case "deny":
			c.Close()
			return nil, errors.New("denied: " + m.Reason)
		case "wait":
			// host user must accept
		case "pake":
			ok := false
			for _, a := range m.Auth {
				p := parties[a.Kind]
				yh, _ := base64.StdEncoding.DecodeString(a.Y)
				tag, _ := base64.StdEncoding.DecodeString(a.Tag)
				if p == nil || len(yh) != 32 {
					continue
				}
				isk, err := p.Key(yh, false)
				if err != nil || !pake.Equal(tag, pake.Tag(isk, "host", p.Share, yh)) {
					continue
				}
				c.isk = isk
				toHost(map[string]any{"k": "confirm", "s": c.sid, "kind": a.Kind, "tag": base64.StdEncoding.EncodeToString(pake.Tag(isk, "ctl", p.Share, yh))})
				ok = true
				break
			}
			if !ok {
				c.Close()
				return nil, errors.New("wrong password")
			}
		case "offer":
			if c.isk == nil {
				continue
			}
			mac, _ := base64.StdEncoding.DecodeString(m.MAC)
			fp := pake.Fingerprint(m.SDP)
			if fp == "" || !pake.Equal(mac, pake.Bind(c.isk, "host", fp)) {
				c.Close()
				return nil, errors.New("fingerprint MAC mismatch (possible MITM)")
			}
			se := webrtc.SettingEngine{}

			api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
			pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: ice})
			if err != nil {
				c.Close()
				return nil, err
			}
			c.pc = pc
			// Mirror the host's pre-negotiated channels (same ids), so new channels never
			// collide and the CLI can use ctl/term directly.
			t, f := true, false
			zero := uint16(0)
			c.chans = map[uint16]*webrtc.DataChannel{}
			for id, label := range []string{"ctl", "in", "key", "file", "term", "cur"} {
				i := uint16(id)
				init := &webrtc.DataChannelInit{Negotiated: &t, ID: &i, Ordered: &t}
				if label == "in" || label == "cur" {
					init.Ordered, init.MaxRetransmits = &f, &zero
				}
				if dc, err := pc.CreateDataChannel(label, init); err == nil {
					c.chans[i] = dc
				}
			}
			pc.OnICECandidate(func(cand *webrtc.ICECandidate) {
				if cand != nil {
					b, _ := json.Marshal(cand.ToJSON())
					toHost(map[string]any{"k": "ice", "s": c.sid, "c": json.RawMessage(b)})
				}
			})
			pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
				switch st {
				case webrtc.PeerConnectionStateConnected:
					select {
					case connected <- nil:
					default:
					}
				case webrtc.PeerConnectionStateFailed:
					select {
					case connected <- errors.New("connection failed"):
					default:
					}
				}
			})
			if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: m.SDP}); err != nil {
				c.Close()
				return nil, err
			}
			for _, ci := range pending {
				pc.AddICECandidate(ci)
			}
			ans, err := pc.CreateAnswer(nil)
			if err == nil {
				err = pc.SetLocalDescription(ans)
			}
			if err != nil {
				c.Close()
				return nil, err
			}
			toHost(map[string]any{"k": "answer", "s": c.sid, "sdp": ans.SDP,
				"mac": base64.StdEncoding.EncodeToString(pake.Bind(c.isk, "ctl", pake.Fingerprint(ans.SDP)))})
			go c.pumpSignal(ctx)
			select {
			case err := <-connected:
				if err != nil {
					c.Close()
					return nil, err
				}
				return c, nil
			case <-ctx.Done():
				c.Close()
				return nil, errors.New("timed out connecting")
			}
		case "ice":
			var ci webrtc.ICECandidateInit
			if json.Unmarshal(m.C, &ci) == nil {
				pending = append(pending, ci)
			}
		}
	}
}

// pumpSignal keeps applying trickled candidates after the answer is sent.
func (c *Client) pumpSignal(ctx context.Context) {
	for {
		_, data, err := c.ws.Read(context.Background())
		if err != nil {
			return
		}
		var e envelope
		if json.Unmarshal(data, &e) != nil || e.T != "from" {
			continue
		}
		var m msg
		if json.Unmarshal(e.Body, &m) != nil || m.S != c.sid {
			continue
		}
		if m.K == "ice" && c.pc != nil {
			var ci webrtc.ICECandidateInit
			if json.Unmarshal(m.C, &ci) == nil {
				c.pc.AddICECandidate(ci)
			}
		}
		if m.K == "bye" {
			c.Close()
			return
		}
	}
}

// Path reports how the connection is routed ("host", "srflx", "relay", ...).
func (c *Client) Path() string {
	if c.pc == nil {
		return ""
	}
	sctp := c.pc.SCTP()
	if sctp == nil || sctp.Transport() == nil || sctp.Transport().ICETransport() == nil {
		return ""
	}
	pair, err := sctp.Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil {
		return ""
	}
	return pair.Local.Typ.String() + " -> " + pair.Remote.Typ.String()
}

// OpenTCP asks the host to dial target ("host:port") and returns the stream.
func (c *Client) OpenTCP(target string) (io.ReadWriteCloser, error) {
	ordered := true
	dc, err := c.pc.CreateDataChannel("tcp:"+target, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		return nil, err
	}
	s := newStream(dc)
	select {
	case <-s.opened:
		return s, nil
	case <-time.After(10 * time.Second):
		dc.Close()
		return nil, errors.New("tunnel open timed out")
	}
}

func (c *Client) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	if c.pc != nil {
		c.pc.Close()
	}
	c.ws.Close(websocket.StatusNormalClosure, "")
}

// stream adapts a data channel to io.ReadWriteCloser with backpressure.
type stream struct {
	dc     *webrtc.DataChannel
	r      *io.PipeReader
	w      *io.PipeWriter
	opened chan struct{}
	low    chan struct{}
	once   sync.Once
}

const streamHighWater = 4 << 20

func newStream(dc *webrtc.DataChannel) *stream {
	r, w := io.Pipe()
	s := &stream{dc: dc, r: r, w: w, opened: make(chan struct{}), low: make(chan struct{}, 1)}
	dc.OnOpen(func() { close(s.opened) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if m.IsString {
			if strings.HasPrefix(string(m.Data), "err:") {
				w.CloseWithError(errors.New(string(m.Data[4:])))
			}
			return
		}
		w.Write(m.Data)
	})
	dc.OnClose(func() { w.Close() })
	dc.SetBufferedAmountLowThreshold(streamHighWater / 4)
	dc.OnBufferedAmountLow(func() {
		select {
		case s.low <- struct{}{}:
		default:
		}
	})
	return s
}

func (s *stream) Read(p []byte) (int, error) { return s.r.Read(p) }

func (s *stream) Write(p []byte) (int, error) {
	const chunk = 60 << 10
	n := 0
	for len(p) > 0 {
		for s.dc.BufferedAmount() > streamHighWater {
			select {
			case <-s.low:
			case <-time.After(time.Second):
			}
		}
		k := min(len(p), chunk)
		if err := s.dc.Send(append([]byte(nil), p[:k]...)); err != nil {
			return n, err
		}
		n += k
		p = p[k:]
	}
	return n, nil
}

func (s *stream) Close() error {
	s.once.Do(func() { s.dc.Close(); s.w.Close() })
	return nil
}

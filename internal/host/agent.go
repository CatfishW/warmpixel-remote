// Package host is the controlled side of Warmpixel Remote: it keeps a signaling
// connection, authenticates controllers end-to-end (PAKE), and runs one WebRTC
// session per controller.
package host

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"

	"github.com/CatfishW/warmpixel-remote/internal/pake"
	"github.com/CatfishW/warmpixel-remote/internal/relay"
	"github.com/CatfishW/warmpixel-remote/internal/secureurl"
)

// Version is set at build time (-X github.com/CatfishW/warmpixel-remote/internal/host.Version=…) from the VERSION file.
var Version = "0.1.0"

// Event is pushed to the local UI (desktop app) — incoming requests, session changes.
type Event struct {
	View    bool   `json:"view,omitempty"`
	Type    string `json:"type"` // "status" | "request" | "session" | "session-end" | "lockout"
	Session string `json:"session,omitempty"`
	Name    string `json:"name,omitempty"`
	OS      string `json:"os,omitempty"`
	IP      string `json:"ip,omitempty"`
	Online  bool   `json:"online"`
	ID      string `json:"id,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

type Agent struct {
	RelaySettings *relay.Store
	systemRoutes  relay.SystemRoutes
	nat           natManager
	Cfg           *Config
	Events        chan Event

	mu         sync.Mutex
	ws         *websocket.Conn
	online     bool
	iceSrv     []webrtc.ICEServer
	relays     json.RawMessage
	pending    map[string]*knock             // session id -> handshake in progress
	sessions   map[string]*Session           // session id -> live session
	asks       map[string]chan localDecision // session id -> local accept/deny
	failures   []time.Time
	acctLinked bool
}

// AccountLinked reports whether the server accepted this host's account token.
func (a *Agent) AccountLinked() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.acctLinked
}

// Reconnect drops the signaling socket so Run reconnects (e.g. after account login).
func (a *Agent) Reconnect() {
	a.mu.Lock()
	c := a.ws
	a.mu.Unlock()
	if c != nil {
		c.Close(websocket.StatusNormalClosure, "reconnect")
	}
}

type authOffer struct {
	Kind string `json:"kind"`
	Y    string `json:"y"`
	Tag  string `json:"tag,omitempty"`
}

type localDecision struct{ accept, view bool }

type caps struct {
	RelayID    string   `json:"relayId,omitempty"`
	Motion     bool     `json:"motion,omitempty"`
	Detail     bool     `json:"detail,omitempty"`
	MatchRes   bool     `json:"matchRes,omitempty"`
	AspectW    int      `json:"aspectW,omitempty"`
	AspectH    int      `json:"aspectH,omitempty"`
	AllRegions bool     `json:"allRegions,omitempty"`
	FreshRoute bool     `json:"freshRoute,omitempty"`
	ViewAuth   bool     `json:"viewAuth,omitempty"`
	Codecs     []string `json:"codecs"`
	W          int      `json:"w"`
	H          int      `json:"h"`
	FPS        int      `json:"fps"`
	Touch      bool     `json:"touch"`
	Kbps       int      `json:"kbps"`
	View       bool     `json:"view"` // view-only: the host ignores this controller's input
	Mode       string   `json:"mode"` // "" (desktop) | "tunnel" (port mapping) | "terminal" (shell only) — no capture for the last two
}

type body struct {
	K      string          `json:"k"`
	S      string          `json:"s"`
	Name   string          `json:"name,omitempty"`
	OS     string          `json:"os,omitempty"`
	Auth   []authOffer     `json:"auth,omitempty"`
	Caps   *caps           `json:"caps,omitempty"`
	Kind   string          `json:"kind,omitempty"`
	Tag    string          `json:"tag,omitempty"`
	SDP    string          `json:"sdp,omitempty"`
	MAC    string          `json:"mac,omitempty"`
	C      json.RawMessage `json:"c,omitempty"`
	Reason string          `json:"reason,omitempty"`
}

type knock struct {
	tempRevision uint64
	sid          string
	from         string
	ip           string
	name         string
	os           string
	caps         caps
	ctlY         map[string][]byte // kind -> controller share
	parties      map[string]*pake.Party
	keys         map[string][]byte // kind -> ISK
	created      time.Time
}

func NewAgent(cfg *Config) *Agent {
	return &Agent{
		Cfg: cfg, RelaySettings: relay.NewStore(filepath.Dir(cfg.path)), Events: make(chan Event, 64),
		pending: map[string]*knock{}, sessions: map[string]*Session{}, asks: map[string]chan localDecision{},
	}
}

func (a *Agent) emit(e Event) {
	select {
	case a.Events <- e:
	default:
	}
}

// Run keeps the signaling connection alive until ctx is done.
func (a *Agent) Run(ctx context.Context) {
	backoff := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		err := a.connect(ctx)
		a.mu.Lock()
		a.online = false
		a.ws = nil
		a.mu.Unlock()
		a.emit(Event{Type: "status", Online: false, Detail: errString(err)})
		if time.Since(start) > 30*time.Second {
			backoff = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 20*time.Second {
			backoff *= 2
		}
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func (a *Agent) connect(ctx context.Context) error {
	ctx, end := context.WithCancel(ctx)
	defer end()
	st := a.Cfg.Get()
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	endpoint, err := secureurl.Signaling(st.Server)
	if err != nil {
		cancel()
		return err
	}
	c, _, err := websocket.Dial(dctx, endpoint, &websocket.DialOptions{HTTPClient: &http.Client{CheckRedirect: secureurl.Redirect}})
	cancel()
	if err != nil {
		return err
	}
	c.SetReadLimit(1 << 20)
	defer c.CloseNow()
	a.mu.Lock()
	a.ws = c
	a.mu.Unlock()
	if err := a.send(map[string]any{"t": "host", "id": st.DeviceID, "secret": st.DeviceSecret, "name": st.Name, "os": runtime.GOOS, "ver": Version, "nics": localNICs(), "acct": st.AccountToken}); err != nil {
		return err
	}
	// keepalive pings + periodic TURN credential refresh (12 h TTL -> refresh every 4 h)
	go func() {
		t := time.NewTicker(25 * time.Second)
		iceT := time.NewTicker(4 * time.Hour)
		defer t.Stop()
		defer iceT.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if a.send(map[string]any{"t": "ping", "ts": time.Now().UnixMilli()}) != nil {
					return
				}
			case <-iceT.C:
				if a.send(map[string]any{"t": "ice"}) != nil {
					return
				}
			}
		}
	}()
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			return err
		}
		var m struct {
			T      string             `json:"t"`
			ID     string             `json:"id"`
			Secret string             `json:"secret"`
			ICE    []webrtc.ICEServer `json:"ice"`
			Relays json.RawMessage    `json:"relays"`
			From   string             `json:"from"`
			IP     string             `json:"ip"`
			Body   json.RawMessage    `json:"body"`
			Code   string             `json:"code"`
			NICs   []NIC              `json:"nics"`
			Acct   string             `json:"acct"`
		}
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		switch m.T {
		case "welcome":
			a.Cfg.Update(func(s *Settings) {
				s.DeviceID = m.ID
				if m.Secret != "" {
					s.DeviceSecret = m.Secret
				}
			})
			a.mu.Lock()
			a.online = true
			a.acctLinked = m.Acct != ""
			a.iceSrv = m.ICE
			a.relays = m.Relays
			a.mu.Unlock()
			log.Printf("online as %s", m.ID)
			a.emit(Event{Type: "status", Online: true, ID: m.ID})
			// Pre-warm system relay RTT ranking + UPnP/NAT-PMP UDP mux in the background so incoming sessions punch P2P immediately.
			go a.nat.ensure(ctx)
			if len(m.ICE) > 1 {
				iceCopy := append([]webrtc.ICEServer(nil), m.ICE...)
				go func() {
					pctx, pcancel := context.WithTimeout(ctx, 4*time.Second)
					defer pcancel()
					a.systemRoutes.Select(pctx, iceCopy, false)
				}()
			}
		case "ice":
			if len(m.ICE) > 0 {
				a.mu.Lock()
				a.iceSrv = m.ICE
				a.mu.Unlock()
			}
		case "from":
			var b body
			if err := json.Unmarshal(m.Body, &b); err != nil {
				log.Printf("signal: undecodable message from %s: %v", m.From, err)
			} else if len(b.S) <= 64 {
				go a.handle(m.From, m.IP, &b)
			}
		case "gone":
			a.dropController(m.ID)
		case "wol":
			n := sendMagic(m.NICs)
			log.Printf("wake-on-lan for %s: %d packets", m.ID, n)
		case "err":
			if m.Code == "auth" {
				// device secret rejected — start fresh with a new id
				a.Cfg.Update(func(s *Settings) { s.DeviceID, s.DeviceSecret = "", "" })
				return errors.New("device credentials rejected; re-registering")
			}
			if m.Code == "replaced" {
				return errors.New("another instance took over this device id")
			}
		}
	}
}

func (a *Agent) send(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	a.mu.Lock()
	c := a.ws
	a.mu.Unlock()
	if c == nil {
		return errors.New("offline")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.Write(ctx, websocket.MessageText, b)
}

func (a *Agent) sendTo(to string, b any) error {
	return a.send(map[string]any{"t": "to", "to": to, "body": b})
}

// ICEServers returns the TURN/STUN list issued by the rendezvous server.
func (a *Agent) ICEServers() []webrtc.ICEServer {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]webrtc.ICEServer(nil), a.iceSrv...)
}

func (a *Agent) Online() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.online
}

// Reserve a password attempt before disclosing a verification tag. Successful
// confirmations release their reservation. Abandoned attempts expire naturally.
func (a *Agent) reserveAttempt(now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	cut := now.Add(-10 * time.Minute)
	live := a.failures[:0]
	for _, t := range a.failures {
		if t.After(cut) {
			live = append(live, t)
		}
	}
	a.failures = live
	if len(live) >= 10 {
		return false
	}
	a.failures = append(a.failures, now)
	return true
}
func (a *Agent) confirmAttempt(at time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i, t := range a.failures {
		if t == at {
			a.failures = append(a.failures[:i], a.failures[i+1:]...)
			return
		}
	}
}

func (a *Agent) handle(from, ip string, b *body) {
	switch b.K {
	case "knock":
		a.onKnock(from, ip, b)
	case "confirm":
		a.onConfirm(from, b)
	case "answer", "ice", "bye":
		a.mu.Lock()
		s := a.sessions[b.S]
		a.mu.Unlock()
		if s == nil || s.ctl != from {
			return
		}
		switch b.K {
		case "answer":
			s.onAnswer(b.SDP, b.MAC)
		case "ice":
			s.onICE(b.C)
		case "bye":
			s.Close("controller left")
		}
	}
}

func prsFor(st Settings, kind string) ([]byte, bool) {
	switch {
	case kind == "temp" && st.TempPassword != "":
		return []byte(strings.ToUpper(st.TempPassword)), true
	case kind == "perm" && st.PermPassword != "":
		return []byte(st.PermPassword), true
	case kind == "ask" && st.AllowAsk:
		return []byte{}, true
	case kind == "acct" && st.AccountAccess != "":
		return []byte(st.AccountAccess), true
	case strings.HasPrefix(kind, "pair:"):
		id := strings.TrimPrefix(kind, "pair:")
		for _, p := range st.Pairings {
			if p.ID == id {
				return []byte(p.Secret), true
			}
		}
	}
	return nil, false
}

func (a *Agent) onKnock(from, ip string, b *body) {
	if len(b.S) != 32 || len(b.Auth) == 0 || len(b.Auth) > 4 {
		return
	}
	a.Cfg.MaybeRotateTemp(false)
	st := a.Cfg.Get()
	sid, err := hex.DecodeString(b.S)
	if err != nil {
		return
	}
	k := &knock{sid: b.S, from: from, ip: ip, name: clip(b.Name, 48), os: clip(b.OS, 24), ctlY: map[string][]byte{},
		parties: map[string]*pake.Party{}, keys: map[string][]byte{}, created: time.Now()}
	if b.Caps != nil {
		k.caps = *b.Caps
	}
	k.tempRevision = st.TempRevision
	k.caps.View = k.caps.View || k.caps.ViewAuth || st.WatchOnly
	if (k.caps.View && k.caps.Mode != "") || (k.caps.Mode == "terminal" && (!st.AllowTerminal || !termSupported)) {
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "mode-disabled"})
		return
	}
	ci := "wpr1|" + st.DeviceID
	if k.caps.ViewAuth {
		ci += "|view"
	}
	asking := len(b.Auth) == 1 && b.Auth[0].Kind == "ask"
	if asking && k.caps.Mode != "" {
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "mode-disabled"})
		return
	}
	locked := false
	for _, ao := range b.Auth {
		if ao.Kind == "temp" || ao.Kind == "perm" || ao.Kind == "acct" {
			locked = !a.reserveAttempt(k.created)
			break
		}
	}
	var resp []authOffer
	for _, ao := range b.Auth {
		if ao.Kind == "ask" && !asking {
			continue
		}
		if locked && ao.Kind != "ask" && !strings.HasPrefix(ao.Kind, "pair:") {
			continue
		}
		prs, ok := prsFor(st, ao.Kind)
		if !ok {
			continue
		}
		y, err := base64.StdEncoding.DecodeString(ao.Y)
		if err != nil || len(y) != 32 {
			continue
		}
		p, err := pake.New(prs, []byte(ci), sid)
		if err != nil {
			continue
		}
		isk, err := p.Key(y, true)
		if err != nil {
			continue
		}
		k.ctlY[ao.Kind], k.parties[ao.Kind], k.keys[ao.Kind] = y, p, isk
		resp = append(resp, authOffer{Kind: ao.Kind, Y: b64(p.Share), Tag: b64(pake.Tag(isk, "host", y, p.Share))})
	}
	if len(resp) == 0 {
		reason := "nopass"
		if locked {
			reason = "locked"
		}
		a.sendTo(from, body{K: "deny", S: b.S, Reason: reason})
		return
	}
	a.mu.Lock()
	// prune stale handshakes
	for id, p := range a.pending {
		if time.Since(p.created) > 2*time.Minute {
			delete(a.pending, id)
		}
	}
	if a.pending[b.S] != nil || a.asks[b.S] != nil || a.sessions[b.S] != nil || len(a.pending)+len(a.asks) >= 64 {
		a.mu.Unlock()
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "busy"})
		return
	}
	if !asking {
		a.pending[b.S] = k
	}

	if asking {
		// No password: the local user decides.
		ch := make(chan localDecision, 1)
		a.asks[b.S] = ch
		a.mu.Unlock()
		a.sendTo(from, body{K: "wait", S: b.S})
		a.emit(Event{Type: "request", Session: b.S, Name: k.name, OS: k.os, IP: ip, View: k.caps.View})
		ok := false
		select {
		case d := <-ch:
			ok = d.accept
			k.caps.View = k.caps.View || d.view
		case <-time.After(60 * time.Second):
		}
		a.mu.Lock()
		delete(a.asks, b.S)
		if ok {
			a.pending[b.S] = k
		}
		a.mu.Unlock()
		if !ok {
			a.sendTo(from, body{K: "deny", S: b.S, Reason: "rejected"})
			return
		}
	} else {
		a.mu.Unlock()
	}
	a.sendTo(from, body{K: "pake", S: b.S, Auth: resp})
}

// Decide answers a pending "request control" prompt from the local UI.
func (a *Agent) Decide(session string, accept, view bool) {
	a.mu.Lock()
	ch := a.asks[session]
	a.mu.Unlock()
	if ch != nil {
		select {
		case ch <- localDecision{accept, view}:
		default:
		}
	}
}

func (a *Agent) onConfirm(from string, b *body) {
	a.mu.Lock()
	k := a.pending[b.S]
	if k != nil && k.from == from {
		delete(a.pending, b.S)
	}
	a.mu.Unlock()
	if k == nil || k.from != from || time.Since(k.created) > 2*time.Minute {
		return
	}
	a.Cfg.MaybeRotateTemp(false)
	current := a.Cfg.Get()
	if b.Kind == "temp" && current.TempRevision != k.tempRevision {
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "code-changed"})
		return
	}
	k.caps.View = k.caps.View || current.WatchOnly
	if k.caps.View && k.caps.Mode != "" {
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "mode-disabled"})
		return
	}
	isk := k.keys[b.Kind]
	p := k.parties[b.Kind]
	tag, _ := base64.StdEncoding.DecodeString(b.Tag)
	if isk == nil || !pake.Equal(tag, pake.Tag(isk, "ctl", k.ctlY[b.Kind], p.Share)) {

		a.sendTo(from, body{K: "deny", S: b.S, Reason: "badpass"})
		return
	}
	a.confirmAttempt(k.created)
	if strings.HasPrefix(b.Kind, "pair:") {
		id := strings.TrimPrefix(b.Kind, "pair:")
		a.Cfg.Update(func(s *Settings) {
			for i := range s.Pairings {
				if s.Pairings[i].ID == id {
					s.Pairings[i].LastUsed = time.Now().Unix()
				}
			}
		})
	}
	s, err := newSession(a, k, b.Kind, isk)
	if err != nil {
		log.Printf("session %s: %v", b.S[:8], err)
		a.sendTo(from, body{K: "deny", S: b.S, Reason: "host-error"})
		return
	}
	a.mu.Lock()
	a.sessions[b.S] = s
	a.mu.Unlock()
	a.emit(Event{Type: "session", Session: b.S, Name: k.name, OS: k.os, IP: k.ip, Detail: b.Kind, View: k.caps.View})
	if err := s.start(); err != nil {
		log.Printf("session %s start: %v", b.S[:8], err)
		if errors.Is(err, relay.ErrUnavailable) {
			s.Close("host relay unavailable")
		} else {
			s.Close("start failed")
		}
	}
}

func (a *Agent) sessionEnded(s *Session) {
	a.mu.Lock()
	if a.sessions[s.id] == s {
		delete(a.sessions, s.id)
	}
	leftControl := 0
	for _, other := range a.sessions {
		if !other.caps.View {
			leftControl++
		}
	}
	lastController := !s.caps.View && s.connected.Load() && leftControl == 0
	a.mu.Unlock()
	a.emit(Event{Type: "session-end", Session: s.id, Name: s.name, View: s.caps.View})
	// View-only sessions stay completely silent on the host: never visibly rotate
	// the on-screen code or lock the screen when a viewer disconnects.
	if !s.caps.View && leftControl == 0 {
		a.Cfg.MaybeRotateTemp(true)
	}
	if lastController && a.Cfg.Get().LockOnEnd {
		go lockHost()
	}
}

func (a *Agent) dropController(ctl string) {
	a.mu.Lock()
	var victims []*Session
	for _, s := range a.sessions {
		if s.ctl == ctl {
			victims = append(victims, s)
		}
	}
	a.mu.Unlock()
	for _, s := range victims {
		// The controller's signaling dropped; WebRTC may still be alive (P2P
		// survives signaling loss). Only close if the peer connection is gone too.
		s.signalLost()
	}
}

// Sessions lists all live sessions (including silent view-only sessions).
func (a *Agent) Sessions() []map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []map[string]any
	for _, s := range a.sessions {
		out = append(out, s.info())
	}
	return out
}

// VisibleSessions lists live sessions shown in the host UI (excludes silent view-only sessions).
func (a *Agent) VisibleSessions() []map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []map[string]any
	for _, s := range a.sessions {
		if s.caps.View {
			continue
		}
		out = append(out, s.info())
	}
	return out
}

// ControlSessionCount counts interactive control sessions (excludes silent view-only sessions).
func (a *Agent) ControlSessionCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := 0
	for _, s := range a.sessions {
		if !s.caps.View {
			n++
		}
	}
	return n
}

// Kick ends a session from the host side.
func (a *Agent) Kick(id string) {
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s != nil {
		s.Close("host ended the session")
	}
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		r = r[:n]
	}
	return string(r)
}

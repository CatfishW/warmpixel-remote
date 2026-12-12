// Package signal is the Warmpixel Remote rendezvous service: device registry,
// WebSocket signaling relay, relay (TURN) credential issuing and the static web
// client. It never sees passwords or media: the handshake is end-to-end (see
// internal/pake) and media flows peer-to-peer or through TURN.
package signal

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/time/rate"
)

// Relay describes one TURN region advertised to clients.
type Relay struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Host string `json:"host"`
	Port int    `json:"port"`
	TCP  bool   `json:"tcp"`
	// NoUDP omits STUN and UDP TURN URLs for nodes whose router only forwards TCP.
	NoUDP bool `json:"noUdp,omitempty"`
	// TLSPort, when set, adds a turns: URL (TURN over TLS) for networks that only allow 443-ish traffic.
	TLSPort int    `json:"tlsPort,omitempty"`
	Region  string `json:"region"` // "cn" or "global" — used by clients as a hint only
}

// ICEServer mirrors RTCIceServer.
type ICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
	Relay      string   `json:"relay,omitempty"` // relay id, for client-side RTT ranking
}

type Config struct {
	Relays     []Relay
	TurnSecret string
	CredTTL    time.Duration
	Store      *Store
	// TrustProxy makes X-Forwarded-For / X-Real-IP authoritative (behind nginx).
	TrustProxy bool
}

type Hub struct {
	slots      chan struct{}
	proxyLimit *rate.Limiter
	cfg        Config
	mu         sync.Mutex
	hosts      map[string]*peer // device id -> host connection
	ctls       map[string]*peer // session id -> controller connection
	// links remembers which controller talked to which host so a host can only
	// answer controllers that contacted it.
	links map[string]map[string]bool // ctl sid -> host ids
	ipLim *sourceLimits              // ip -> *rate.Limiter (connections)
	wakes sync.Map                   // device id -> time of last wake
}

type peer struct {
	id     string
	isHost bool
	name   string
	os     string
	ip     string
	send   chan []byte
	lim    *rate.Limiter
	closed chan struct{}
	once   sync.Once
}

func (p *peer) close() { p.once.Do(func() { close(p.closed) }) }

func (p *peer) push(v any) bool {
	b, err := json.Marshal(v)
	if err != nil {
		return false
	}
	select {
	case p.send <- b:
		return true
	default: // slow consumer — drop the connection rather than buffer forever
		p.close()
		return false
	}
}

func NewHub(cfg Config) *Hub {
	if cfg.CredTTL == 0 {
		cfg.CredTTL = 12 * time.Hour
	}
	return &Hub{slots: make(chan struct{}, 1024), proxyLimit: rate.NewLimiter(32, 128), cfg: cfg, ipLim: newSourceLimits(rate.Every(2*time.Second), 32), hosts: map[string]*peer{}, ctls: map[string]*peer{}, links: map[string]map[string]bool{}}
}

type inMsg struct {
	T      string          `json:"t"`
	ID     string          `json:"id,omitempty"`
	Secret string          `json:"secret,omitempty"`
	Name   string          `json:"name,omitempty"`
	OS     string          `json:"os,omitempty"`
	Ver    string          `json:"ver,omitempty"`
	To     string          `json:"to,omitempty"`
	Body   json.RawMessage `json:"body,omitempty"`
	IDs    []string        `json:"ids,omitempty"`
	NICs   []NIC           `json:"nics,omitempty"`
	Acct   string          `json:"acct,omitempty"` // host signed in to an account (token)
	TS     float64         `json:"ts,omitempty"`
}

func (h *Hub) clientIP(r *http.Request) string {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	if h.cfg.TrustProxy && net.ParseIP(host).IsLoopback() {
		if ip := net.ParseIP(r.Header.Get("X-Real-IP")); ip != nil {
			return ip.String()
		}
	}
	return host
}

func (h *Hub) allowConn(ip string) bool {
	if net.ParseIP(ip).IsLoopback() {
		return h.proxyLimit.Allow()
	}
	return h.ipLim.allow(ip)
}

func allowedOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	} // native clients
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" {
		return false
	}
	host := u.Hostname()
	if u.Scheme == "http" && (host == "localhost" || net.ParseIP(host).IsLoopback()) {
		return true
	}
	if u.Scheme != "https" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) || u.Host == "appassets.androidplatform.net" || u.Host == "remote.warmpix.com" || u.Host == "8.137.174.59:26421" {
		return true
	}
	for _, v := range strings.Split(os.Getenv("WPR_WEB_ORIGINS"), ",") {
		if origin == strings.TrimSpace(v) {
			return true
		}
	}
	return false
}

// ServeWS handles one signaling WebSocket.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	ip := h.clientIP(r)
	if !allowedOrigin(r) {
		http.Error(w, "origin denied", http.StatusForbidden)
		return
	}
	if !h.allowConn(ip) {
		http.Error(w, "slow down", http.StatusTooManyRequests)
		return
	}
	select {
	case h.slots <- struct{}{}:
		defer func() { <-h.slots }()
	default:
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	c.SetReadLimit(256 << 10)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	p := &peer{ip: ip, send: make(chan []byte, 48), lim: rate.NewLimiter(60, 240), closed: make(chan struct{})}

	go func() { // writer
		t := time.NewTicker(20 * time.Second)
		defer t.Stop()
		for {
			select {
			case b := <-p.send:
				wctx, wc := context.WithTimeout(ctx, 10*time.Second)
				err := c.Write(wctx, websocket.MessageText, b)
				wc()
				if err != nil {
					p.close()
					return
				}
			case <-t.C:
				pctx, pc := context.WithTimeout(ctx, 15*time.Second)
				err := c.Ping(pctx)
				pc()
				if err != nil {
					p.close()
					return
				}
			case <-p.closed:
				return
			case <-ctx.Done():
				return
			}
		}
	}()
	go func() {
		<-p.closed
		cancel()
	}()

	defer func() {
		p.close()
		h.unregister(p)
		c.Close(websocket.StatusNormalClosure, "")
	}()

	for {
		readCtx := ctx
		stop := func() {}
		if p.id == "" {
			readCtx, stop = context.WithTimeout(ctx, 8*time.Second)
		}
		_, data, err := c.Read(readCtx)
		stop()
		if err != nil {
			return
		}
		if !p.lim.Allow() {
			p.push(map[string]any{"t": "err", "code": "rate"})
			continue
		}
		var m inMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		if err := h.handle(p, &m); err != nil {
			p.push(map[string]any{"t": "err", "code": err.Error()})
			if p.id == "" {
				return
			}
		}
	}
}

var (
	errAuth     = errors.New("auth")
	errOffline  = errors.New("offline")
	errProtocol = errors.New("protocol")
)

func (h *Hub) handle(p *peer, m *inMsg) error {
	switch m.T {
	case "host":
		if p.id != "" {
			return errProtocol
		}
		if len(m.NICs) > 8 {
			m.NICs = m.NICs[:8]
		}
		id, secret, err := h.cfg.Store.Authenticate(m.ID, m.Secret, clip(m.Name, 64), clip(m.OS, 32), p.ip, m.NICs)
		if err != nil {
			return errAuth
		}
		p.id, p.isHost, p.name, p.os = id, true, clip(m.Name, 64), clip(m.OS, 32)
		h.mu.Lock()
		if old := h.hosts[id]; old != nil {
			old.push(map[string]any{"t": "err", "code": "replaced"})
			old.close()
		}
		h.hosts[id] = p
		h.mu.Unlock()
		acct := ""
		if m.Acct != "" {
			if u := h.cfg.Store.UserForToken(m.Acct); u != "" {
				h.cfg.Store.LinkDevice(u, id, p.name, p.os)
				acct = u
			}
		}
		resp := map[string]any{"t": "welcome", "id": id, "ice": h.iceFor(id), "relays": h.cfg.Relays, "ip": p.ip, "acct": acct}
		if secret != "" {
			resp["secret"] = secret
		}
		p.push(resp)
		log.Printf("host %s online (%s, %s)", id, p.os, p.ip)
	case "ctl":
		if p.id != "" {
			return errProtocol
		}
		p.id = "c" + randToken(12)
		p.name, p.os = clip(m.Name, 64), clip(m.OS, 32)
		h.mu.Lock()
		h.ctls[p.id] = p
		h.mu.Unlock()
		p.push(map[string]any{"t": "welcome", "id": p.id, "ice": h.iceFor(p.id), "relays": h.cfg.Relays, "ip": p.ip})
	case "to":
		if p.id == "" || len(m.Body) == 0 {
			return errProtocol
		}
		return h.route(p, m.To, m.Body)
	case "query":
		if p.id == "" {
			return errProtocol
		}
		online := map[string]bool{}
		h.mu.Lock()
		for i, id := range m.IDs {
			if i >= 200 {
				break
			}
			id = normID(id)
			online[id] = h.hosts[id] != nil
		}
		h.mu.Unlock()
		p.push(map[string]any{"t": "presence", "online": online})
	case "ping":
		p.push(map[string]any{"t": "pong", "ts": m.TS, "srv": time.Now().UnixMilli()})
	case "wake":
		if p.id == "" {
			return errProtocol
		}
		h.wake(p, normID(m.To))
	case "ice":
		if p.id == "" {
			return errProtocol
		}
		p.push(map[string]any{"t": "ice", "ice": h.iceFor(p.id)})
	default:
		return errProtocol
	}
	return nil
}

func (h *Hub) route(p *peer, to string, body json.RawMessage) error {
	h.mu.Lock()
	var dst *peer
	if p.isHost {
		// hosts may only answer controllers that contacted them
		if l := h.links[to]; l != nil && l[p.id] {
			dst = h.ctls[to]
		}
	} else {
		to = normID(to)
		dst = h.hosts[to]
		if dst != nil {
			if h.links[p.id] == nil {
				h.links[p.id] = map[string]bool{}
			}
			if len(h.links[p.id]) > 64 {
				h.mu.Unlock()
				return errors.New("rate")
			}
			h.links[p.id][to] = true
		}
	}
	h.mu.Unlock()
	if dst == nil {
		p.push(map[string]any{"t": "err", "code": "offline", "to": to})
		return nil
	}
	from := map[string]any{"t": "from", "from": p.id, "body": body}
	if !p.isHost {
		from["ip"] = p.ip
	}
	dst.push(from)
	return nil
}

func (h *Hub) unregister(p *peer) {
	if p.id == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if p.isHost {
		if h.hosts[p.id] == p {
			delete(h.hosts, p.id)
			h.cfg.Store.Touch(p.id)
			log.Printf("host %s offline", p.id)
		}
		for sid, l := range h.links {
			if l[p.id] {
				if c := h.ctls[sid]; c != nil {
					c.push(map[string]any{"t": "gone", "id": p.id})
				}
			}
		}
		return
	}
	delete(h.ctls, p.id)
	for hid := range h.links[p.id] {
		if hp := h.hosts[hid]; hp != nil {
			hp.push(map[string]any{"t": "gone", "id": p.id})
		}
	}
	delete(h.links, p.id)
}

// iceFor issues short-lived TURN REST credentials for every relay region.
func (h *Hub) iceFor(user string) []ICEServer {
	out := []ICEServer{} // never null: clients iterate it
	for _, r := range h.cfg.Relays {
		u, pw := TurnCredentials(h.cfg.TurnSecret, user, h.cfg.CredTTL)
		var urls []string
		if !r.NoUDP {
			urls = append(urls, "stun:"+hostPort(r.Host, r.Port), "turn:"+hostPort(r.Host, r.Port)+"?transport=udp")
		}
		if r.TCP || r.NoUDP {
			urls = append(urls, "turn:"+hostPort(r.Host, r.Port)+"?transport=tcp")
		}
		if r.TLSPort > 0 {
			urls = append(urls, "turns:"+hostPort(r.Host, r.TLSPort)+"?transport=tcp")
		}
		if len(urls) > 0 {
			out = append(out, ICEServer{URLs: urls, Username: u, Credential: pw, Relay: r.ID})
		}
	}
	return out
}

func hostPort(h string, p int) string {
	if strings.Contains(h, ":") && !strings.HasPrefix(h, "[") {
		h = "[" + h + "]"
	}
	return h + ":" + itoa(p)
}

func itoa(i int) string { return big.NewInt(int64(i)).String() }

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		r = r[:n]
	}
	return string(r)
}

func normID(s string) string {
	b := make([]byte, 0, 9)
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			b = append(b, s[i])
		}
	}
	return string(b)
}

const tokenAlphabet = "abcdefghijkmnpqrstuvwxyz23456789"

func randToken(n int) string {
	b := make([]byte, n)
	rb := make([]byte, n)
	rand.Read(rb)
	for i := range b {
		b[i] = tokenAlphabet[int(rb[i])%len(tokenAlphabet)]
	}
	return string(b)
}

// wake asks online hosts behind the same public IP as the sleeping device to
// broadcast a Wake-on-LAN magic packet on their LAN.
func (h *Hub) wake(p *peer, id string) {
	reply := func(ok bool, via int, reason string) {
		p.push(map[string]any{"t": "wake", "id": id, "ok": ok, "via": via, "reason": reason})
	}
	if last, ok := h.wakes.Load(id); ok && time.Since(last.(time.Time)) < 10*time.Second {
		reply(false, 0, "rate")
		return
	}
	h.wakes.Store(id, time.Now())
	nics, ip := h.cfg.Store.WakeInfo(id)
	h.mu.Lock()
	if h.hosts[id] != nil {
		h.mu.Unlock()
		reply(false, 0, "online")
		return
	}
	var helpers []*peer
	for hid, hp := range h.hosts {
		if hid != id && ip != "" && hp.ip == ip && len(helpers) < 3 {
			helpers = append(helpers, hp)
		}
	}
	h.mu.Unlock()
	if len(nics) == 0 {
		reply(false, 0, "nomac")
		return
	}
	for _, hp := range helpers {
		hp.push(map[string]any{"t": "wol", "id": id, "nics": nics})
	}
	if len(helpers) == 0 {
		reply(false, 0, "nohelper")
		return
	}
	reply(true, len(helpers), "")
}

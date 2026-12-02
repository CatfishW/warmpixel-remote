package signal

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"golang.org/x/time/rate"
)

// PrivateRelayCredentials is installed only on a standalone TURN node. The
// enrollment token can mint temporary client credentials, never TURN signing keys.
func PrivateRelayCredentials(ip string, port int, secret, invite string, trustProxy bool) (http.Handler, error) {
	addr, e := netip.ParseAddr(ip)
	if e != nil || !addr.Is4() || port < 1 || port > 65535 || len(secret) < 16 || len(invite) < 24 || len(invite) > 512 || strings.IndexFunc(invite, func(r rune) bool { return r < 33 || r > 126 }) >= 0 || secret == invite {
		return nil, errors.New("private TURN needs an IPv4 address, a valid listen port and separate TURN and enrollment secrets (enrollment minimum 24 characters)")
	}
	digest := sha256.Sum256([]byte(invite))
	source := newSourceLimits(rate.Every(time.Second), 16)
	global := rate.NewLimiter(80, 160)
	host := netip.AddrPortFrom(addr, uint16(port)).String()
	h := Hub{cfg: Config{TrustProxy: trustProxy}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Vary", "Origin")
		if !allowedOrigin(r) {
			http.Error(w, "origin denied", 403)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization")
			w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST, OPTIONS")
			http.Error(w, "method not allowed", 405)
			return
		}
		if !global.Allow() || !source.allow(h.clientIP(r)) {
			http.Error(w, "try later", 429)
			return
		}
		value, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		presented := sha256.Sum256([]byte(value))
		if !ok || subtle.ConstantTimeCompare(digest[:], presented[:]) != 1 {
			http.Error(w, "invalid enrollment token", 401)
			return
		}
		const ttl = 12 * time.Hour
		user, password := TurnCredentials(secret, "member-"+randToken(12), ttl)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		expires, _, _ := strings.Cut(user, ":")
		exp, _ := strconv.ParseInt(expires, 10, 64)
		_ = json.NewEncoder(w).Encode(struct {
			ICE     []ICEServer `json:"ice"`
			Expires int64       `json:"expires"`
		}{
			[]ICEServer{{Relay: "private", URLs: []string{"turn:" + host + "?transport=udp", "turn:" + host + "?transport=tcp"}, Username: user, Credential: password}}, exp,
		})
	}), nil
}

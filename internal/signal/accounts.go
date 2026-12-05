package signal

// Accounts with end-to-end encrypted device sync.
//
// The client derives everything from the password locally (see web/src/net/account.ts):
//   master = PBKDF2-SHA256(password, "wpr-account-v1|"+lower(user), 310000)
//   auth   = HMAC(master, "auth")         -> sent here; we store argon2id(auth)
//   enc    = HMAC(master, "enc")          -> never sent; encrypts the device vault (AES-GCM)
//   access = HMAC(master, "host-access")  -> never sent; hosts of this account accept it (PAKE)
// So this server can neither read the synced devices (they hold pairing secrets)
// nor connect to anyone's machines.

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
	"golang.org/x/crypto/argon2"
	"golang.org/x/time/rate"
)

var (
	bUsers   = []byte("users")
	bTokens  = []byte("tokens")
	bVaults  = []byte("vaults")
	bAcctDev = []byte("acctdevs")
)

var userRe = regexp.MustCompile(`^[a-zA-Z0-9_.@\-]{3,40}$`)

type userRec struct {
	Name    string `json:"n"`
	Salt    string `json:"s"`
	Hash    string `json:"h"`
	Created int64  `json:"c"`
}

type tokenRec struct {
	User string `json:"u"`
	Exp  int64  `json:"e"`
}

type vaultRec struct {
	Ver  int64  `json:"v"`
	Blob string `json:"b"` // base64(iv || AES-GCM ciphertext), opaque to us
	At   int64  `json:"t"`
}

type acctDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	OS   string `json:"os"`
	Seen int64  `json:"seen"`
}

func (s *Store) initAccounts() error {
	return s.db.Update(func(tx *bolt.Tx) error {
		for _, b := range [][]byte{bUsers, bTokens, bVaults, bAcctDev} {
			if _, err := tx.CreateBucketIfNotExists(b); err != nil {
				return err
			}
		}
		return nil
	})
}

func hashAuth(auth, salt []byte) string {
	return hex.EncodeToString(argon2.IDKey(auth, salt, 2, 32*1024, 2, 32))
}

func newToken() string {
	b := make([]byte, 32)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func tokenKey(t string) []byte {
	h := sha256.Sum256([]byte("wpr-token|" + t))
	return h[:]
}

var (
	errExists   = errors.New("exists")
	errBadLogin = errors.New("badlogin")
	errConflict = errors.New("conflict")
)

func (s *Store) Register(user string, auth []byte) (string, error) {
	key := strings.ToLower(user)
	salt := make([]byte, 16)
	rand.Read(salt)
	tok := newToken()
	err := s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bUsers)
		if b.Get([]byte(key)) != nil {
			return errExists
		}
		rec, _ := json.Marshal(userRec{Name: user, Salt: hex.EncodeToString(salt), Hash: hashAuth(auth, salt), Created: time.Now().Unix()})
		if err := b.Put([]byte(key), rec); err != nil {
			return err
		}
		t, _ := json.Marshal(tokenRec{User: key, Exp: time.Now().Add(180 * 24 * time.Hour).Unix()})
		return tx.Bucket(bTokens).Put(tokenKey(tok), t)
	})
	return tok, err
}

func (s *Store) Login(user string, auth []byte) (string, error) {
	key := strings.ToLower(user)
	var rec userRec
	if err := s.db.View(func(tx *bolt.Tx) error {
		raw := tx.Bucket(bUsers).Get([]byte(key))
		if raw == nil {
			return errBadLogin
		}
		return json.Unmarshal(raw, &rec)
	}); err != nil {
		hashAuth(auth, []byte("timing-equalizer")) // same cost for unknown users
		return "", errBadLogin
	}
	salt, _ := hex.DecodeString(rec.Salt)
	if subtle.ConstantTimeCompare([]byte(hashAuth(auth, salt)), []byte(rec.Hash)) != 1 {
		return "", errBadLogin
	}
	tok := newToken()
	err := s.db.Update(func(tx *bolt.Tx) error {
		t, _ := json.Marshal(tokenRec{User: key, Exp: time.Now().Add(180 * 24 * time.Hour).Unix()})
		return tx.Bucket(bTokens).Put(tokenKey(tok), t)
	})
	return tok, err
}

// UserForToken returns the account key for a valid token, or "".
func (s *Store) UserForToken(tok string) string {
	if tok == "" {
		return ""
	}
	var rec tokenRec
	_ = s.db.View(func(tx *bolt.Tx) error {
		if raw := tx.Bucket(bTokens).Get(tokenKey(tok)); raw != nil {
			json.Unmarshal(raw, &rec)
		}
		return nil
	})
	if rec.User == "" || time.Now().Unix() > rec.Exp {
		return ""
	}
	return rec.User
}

func (s *Store) Logout(tok string) {
	_ = s.db.Update(func(tx *bolt.Tx) error { return tx.Bucket(bTokens).Delete(tokenKey(tok)) })
}

func (s *Store) Vault(user string) vaultRec {
	var v vaultRec
	_ = s.db.View(func(tx *bolt.Tx) error {
		if raw := tx.Bucket(bVaults).Get([]byte(user)); raw != nil {
			json.Unmarshal(raw, &v)
		}
		return nil
	})
	return v
}

// PutVault stores a new vault if ver matches the current version (optimistic concurrency).
func (s *Store) PutVault(user string, ver int64, blob string) (int64, error) {
	var next int64
	err := s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bVaults)
		var cur vaultRec
		if raw := b.Get([]byte(user)); raw != nil {
			json.Unmarshal(raw, &cur)
		}
		if cur.Ver != ver {
			next = cur.Ver
			return errConflict
		}
		next = cur.Ver + 1
		v, _ := json.Marshal(vaultRec{Ver: next, Blob: blob, At: time.Now().Unix()})
		return b.Put([]byte(user), v)
	})
	return next, err
}

// LinkDevice records that a host is signed in to an account (no secrets involved).
func (s *Store) LinkDevice(user, id, name, osName string) {
	_ = s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bAcctDev)
		var list []acctDevice
		if raw := b.Get([]byte(user)); raw != nil {
			json.Unmarshal(raw, &list)
		}
		out := list[:0]
		for _, d := range list {
			if d.ID != id {
				out = append(out, d)
			}
		}
		out = append(out, acctDevice{ID: id, Name: name, OS: osName, Seen: time.Now().Unix()})
		if len(out) > 100 {
			out = out[len(out)-100:]
		}
		v, _ := json.Marshal(out)
		return b.Put([]byte(user), v)
	})
}

func (s *Store) UnlinkDevice(user, id string) {
	_ = s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bAcctDev)
		var list []acctDevice
		if raw := b.Get([]byte(user)); raw != nil {
			json.Unmarshal(raw, &list)
		}
		out := list[:0]
		for _, d := range list {
			if d.ID != id {
				out = append(out, d)
			}
		}
		v, _ := json.Marshal(out)
		return b.Put([]byte(user), v)
	})
}

func (s *Store) AccountDevices(user string) []acctDevice {
	var list []acctDevice
	_ = s.db.View(func(tx *bolt.Tx) error {
		if raw := tx.Bucket(bAcctDev).Get([]byte(user)); raw != nil {
			json.Unmarshal(raw, &list)
		}
		return nil
	})
	return list
}

// DeleteAccount removes the user, their vault, device links and tokens.
func (s *Store) DeleteAccount(user string) {
	_ = s.db.Update(func(tx *bolt.Tx) error {
		tx.Bucket(bUsers).Delete([]byte(user))
		tx.Bucket(bVaults).Delete([]byte(user))
		tx.Bucket(bAcctDev).Delete([]byte(user))
		c := tx.Bucket(bTokens).Cursor()
		for k, v := c.First(); k != nil; k, v = c.Next() {
			var t tokenRec
			if json.Unmarshal(v, &t) == nil && t.User == user {
				c.Delete()
			}
		}
		return nil
	})
}

// ---- HTTP

type accountAPI struct {
	hub      *Hub
	st       *Store
	lim      *sourceLimits
	proxyLim *rate.Limiter
	workers  chan struct{}
}

func (a *accountAPI) allow(ip string) bool {
	if net.ParseIP(ip).IsLoopback() {
		return a.proxyLim.Allow()
	}
	return a.lim.allow(ip)
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func jsonOut(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

// RegisterAccountAPI mounts /api/account/* on mux.
func (h *Hub) RegisterAccountAPI(mux *http.ServeMux) error {
	if err := h.cfg.Store.initAccounts(); err != nil {
		return err
	}
	a := &accountAPI{
		hub:      h,
		st:       h.cfg.Store,
		lim:      newSourceLimits(rate.Every(3*time.Second), 10),
		proxyLim: rate.NewLimiter(rate.Every(200*time.Millisecond), 40),
		workers:  make(chan struct{}, 8),
	}
	cors := func(f http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			// Token auth (no cookies), so any origin may call — the desktop app runs on 127.0.0.1.
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
			if r.Method == http.MethodOptions {
				w.WriteHeader(204)
				return
			}
			f(w, r)
		}
	}
	type cred struct {
		User string `json:"user"`
		Auth string `json:"auth"` // hex HMAC(master, "auth")
	}
	readCred := func(w http.ResponseWriter, r *http.Request) (cred, []byte, bool) {
		var c cred
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&c) != nil {
			jsonOut(w, 400, map[string]string{"error": "请求格式无效"})
			return c, nil, false
		}
		c.User = strings.TrimSpace(c.User)
		if !userRe.MatchString(c.User) {
			jsonOut(w, 400, map[string]string{"error": "账号名需 3–40 位字母、数字或 _.@-"})
			return c, nil, false
		}
		auth, err := hex.DecodeString(c.Auth)
		if err != nil || len(auth) != 32 {
			jsonOut(w, 400, map[string]string{"error": "bad auth"})
			return c, nil, false
		}
		return c, auth, true
	}
	mux.HandleFunc("/api/account/register", cors(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			jsonOut(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		if !a.allow(h.clientIP(r)) {
			jsonOut(w, 429, map[string]string{"error": "请稍后再试"})
			return
		}
		select {
		case a.workers <- struct{}{}:
			defer func() { <-a.workers }()
		default:
			jsonOut(w, 429, map[string]string{"error": "请稍后再试"})
			return
		}
		c, auth, ok := readCred(w, r)
		if !ok {
			return
		}
		tok, err := a.st.Register(c.User, auth)
		if err == errExists {
			jsonOut(w, 409, map[string]string{"error": "账号已存在"})
			return
		}
		if err != nil {
			jsonOut(w, 500, map[string]string{"error": "注册失败"})
			return
		}
		jsonOut(w, 200, map[string]string{"token": tok, "user": c.User})
	}))
	mux.HandleFunc("/api/account/login", cors(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			jsonOut(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		if !a.allow(h.clientIP(r)) {
			jsonOut(w, 429, map[string]string{"error": "尝试太频繁，请稍后再试"})
			return
		}
		select {
		case a.workers <- struct{}{}:
			defer func() { <-a.workers }()
		default:
			jsonOut(w, 429, map[string]string{"error": "请稍后再试"})
			return
		}
		c, auth, ok := readCred(w, r)
		if !ok {
			return
		}
		tok, err := a.st.Login(c.User, auth)
		if err != nil {
			jsonOut(w, 401, map[string]string{"error": "账号或密码错误"})
			return
		}
		jsonOut(w, 200, map[string]string{"token": tok, "user": c.User})
	}))
	authed := func(f func(w http.ResponseWriter, r *http.Request, user string)) http.HandlerFunc {
		return cors(func(w http.ResponseWriter, r *http.Request) {
			user := a.st.UserForToken(bearer(r))
			if user == "" {
				jsonOut(w, 401, map[string]string{"error": "请重新登录"})
				return
			}
			f(w, r, user)
		})
	}
	mux.HandleFunc("/api/account/logout", authed(func(w http.ResponseWriter, r *http.Request, user string) {
		a.st.Logout(bearer(r))
		jsonOut(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("/api/account/delete", authed(func(w http.ResponseWriter, r *http.Request, user string) {
		if r.Method != http.MethodPost {
			jsonOut(w, 405, nil)
			return
		}
		a.st.DeleteAccount(user)
		jsonOut(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("/api/account/vault", authed(func(w http.ResponseWriter, r *http.Request, user string) {
		switch r.Method {
		case http.MethodGet:
			v := a.st.Vault(user)
			jsonOut(w, 200, map[string]any{"ver": v.Ver, "blob": v.Blob, "at": v.At})
		case http.MethodPut:
			var in struct {
				Ver  int64  `json:"ver"`
				Blob string `json:"blob"`
			}
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in) != nil || len(in.Blob) > 900<<10 {
				jsonOut(w, 400, map[string]string{"error": "bad vault"})
				return
			}
			next, err := a.st.PutVault(user, in.Ver, in.Blob)
			if err == errConflict {
				jsonOut(w, 409, map[string]any{"ver": next})
				return
			}
			if err != nil {
				jsonOut(w, 500, nil)
				return
			}
			jsonOut(w, 200, map[string]any{"ver": next})
		default:
			jsonOut(w, 405, nil)
		}
	}))
	mux.HandleFunc("/api/account/devices", authed(func(w http.ResponseWriter, r *http.Request, user string) {
		if r.Method == http.MethodDelete {
			a.st.UnlinkDevice(user, normID(r.URL.Query().Get("id")))
			jsonOut(w, 200, map[string]bool{"ok": true})
			return
		}
		list := a.st.AccountDevices(user)
		out := make([]map[string]any, 0, len(list))
		h.mu.Lock()
		for _, d := range list {
			out = append(out, map[string]any{"id": d.ID, "name": d.Name, "os": d.OS, "seen": d.Seen, "online": h.hosts[d.ID] != nil})
		}
		h.mu.Unlock()
		jsonOut(w, 200, out)
	}))
	return nil
}

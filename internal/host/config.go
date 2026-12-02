package host

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"
)

// Pairing is a controller that chose "remember this device": it can connect
// again with its pairing secret instead of a password.
type Pairing struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Secret   string `json:"secret"`
	Created  int64  `json:"created"`
	LastUsed int64  `json:"lastUsed"`
}

type Settings struct {
	TempRevision   uint64 `json:"tempRevision,omitempty"`
	WatchOnly      bool   `json:"watchOnly,omitempty"`
	Server         string `json:"server"`
	DeviceID       string `json:"deviceId"`
	DeviceSecret   string `json:"deviceSecret"`
	Name           string `json:"name"`
	TempPassword   string `json:"tempPassword"`
	TempRefresh    string `json:"tempRefresh"` // "never" | "session" | "1h" | "24h"
	TempIssued     int64  `json:"tempIssued"`
	PermPassword   string `json:"permPassword,omitempty"`
	AllowAsk       bool   `json:"allowAsk"`      // allow "request control" without a password (host user clicks accept)
	ConfirmAlways  bool   `json:"confirmAlways"` // ask the local user even when the password is right
	AllowFiles     bool   `json:"allowFiles"`
	AllowClipboard bool   `json:"allowClipboard"`
	AllowAudio     bool   `json:"allowAudio"`
	AllowTerminal  bool   `json:"allowTerminal"`
	AllowPower     bool   `json:"allowPower"`
	LockOnEnd      bool   `json:"lockOnEnd"`               // lock the host when the last session ends
	MaxFPS         int    `json:"maxFps"`                  // host-side cap (0 = display refresh)
	DisableTunnel  bool   `json:"disableTunnel,omitempty"` // turn off port mapping (端口映射)
	// Account (optional): this host is listed under the account and accepts
	// password-free connections from clients signed in to the same account.
	AccountUser   string    `json:"accountUser,omitempty"`
	AccountToken  string    `json:"accountToken,omitempty"`
	AccountAccess string    `json:"accountAccess,omitempty"` // client-derived; the server never sees it
	Pairings      []Pairing `json:"pairings"`
	// Updates install by themselves when no one is connected (zero value = on).
	NoAutoUpdate bool `json:"noAutoUpdate,omitempty"`
	// Start-at-login (with crash restart) is switched on once, on the first run of
	// a build that has it; after that the user's choice in settings stands.
	AutostartInit bool `json:"autostartInit,omitempty"`
}

type Config struct {
	mu   sync.Mutex
	path string
	S    Settings
}

const tempAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ" // no 0/O/1/I/L

func NewTempPassword() string {
	b := make([]byte, 6)
	r := make([]byte, 6)
	rand.Read(r)
	for i := range b {
		b[i] = tempAlphabet[int(r[i])%len(tempAlphabet)]
	}
	return string(b)
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func DataDir() string {
	if d := os.Getenv("WPR_DATA_DIR"); d != "" {
		return d
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = os.TempDir()
	}
	name := "warmpixel-remote"
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		name = "Warmpixel Remote"
	}
	return filepath.Join(base, name)
}

func LoadConfig(dir, defaultServer string) (*Config, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	c := &Config{path: filepath.Join(dir, "host.json")}
	if b, err := os.ReadFile(c.path); err == nil {
		_ = json.Unmarshal(b, &c.S)
	} else {
		host, _ := os.Hostname()
		c.S = Settings{
			Name: host, TempRefresh: "never", AllowAsk: true, AllowFiles: true, AllowClipboard: true,
			AllowAudio: true, AllowTerminal: true, AllowPower: true,
		}
	}
	if c.S.Server == "" {
		c.S.Server = defaultServer
	}
	if c.S.Name == "" {
		c.S.Name, _ = os.Hostname()
	}
	if c.S.TempPassword == "" {
		c.S.TempPassword = NewTempPassword()
		c.S.TempIssued = time.Now().Unix()
	}
	return c, c.saveLocked()
}

func (c *Config) Get() Settings {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.S
	s.Pairings = append([]Pairing(nil), c.S.Pairings...)
	return s
}

func (c *Config) Update(f func(s *Settings)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	old := c.S
	c.S.Pairings = append([]Pairing(nil), old.Pairings...)
	f(&c.S)
	if err := c.saveLocked(); err != nil {
		c.S = old
		return err
	}
	return nil
}

func (c *Config) saveLocked() error {
	b, err := json.MarshalIndent(c.S, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(c.path), ".host-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(b); err == nil {
		err = tmp.Sync()
	}
	if e := tmp.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	for i := 0; ; i++ {
		err = os.Rename(tmp.Name(), c.path)
		// A Windows reader or a scanner can briefly hold the destination open.
		if err == nil || runtime.GOOS != "windows" || i == 3 || (!errors.Is(err, os.ErrPermission) && !errors.Is(err, syscall.Errno(32))) {
			return err
		}
		time.Sleep(time.Duration(20<<i) * time.Millisecond)
	}
}

// RotateTemp persists the new code before making it visible to local clients.
func (c *Config) RotateTemp() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rotateLocked()
}

func (c *Config) rotateLocked() error {
	old := c.S
	code := NewTempPassword()
	for code == old.TempPassword {
		code = NewTempPassword()
	}
	c.S.TempPassword, c.S.TempIssued = code, time.Now().Unix()
	c.S.TempRevision++
	if err := c.saveLocked(); err != nil {
		c.S = old
		return err
	}
	return nil
}

func (c *Config) MaybeRotateTemp(sessionEnded bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	age := time.Since(time.Unix(c.S.TempIssued, 0))
	if (c.S.TempRefresh == "session" && sessionEnded) || (c.S.TempRefresh == "1h" && age >= time.Hour) || (c.S.TempRefresh == "24h" && age >= 24*time.Hour) {
		_ = c.rotateLocked()
	}
}

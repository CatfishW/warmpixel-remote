package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/autostart"
	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/CatfishW/warmpixel-remote/internal/relay"
	"github.com/CatfishW/warmpixel-remote/internal/webui"
)

// The local UI is the same web client served from 127.0.0.1 with an extra
// /local/api for host-side state (device code, password, accept prompts).
// Every API call needs the per-launch token and a loopback Host header
// (DNS-rebinding defence).

var (
	uiToken    string
	subsMu     sync.Mutex
	subs       = map[chan host.Event]bool{}
	showUIFunc = platformShowUI
)

func uiBroadcast(e host.Event) {
	subsMu.Lock()
	defer subsMu.Unlock()
	for c := range subs {
		select {
		case c <- e:
		default:
		}
	}
}

func startUI(ctx context.Context, a *host.Agent, upd *updater, addr, webDir, dataDir string) (string, error) {
	b := make([]byte, 16)
	rand.Read(b)
	uiToken = hex.EncodeToString(b)
	ln, err := net.Listen("tcp", addr)
	if err != nil && !strings.HasSuffix(addr, ":0") {
		// Fixed port taken (another app): fall back to any free port.
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		return "", err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if prior := updateWindowToken(dataDir, "127.0.0.1:"+itoa(port), host.Version, time.Now()); prior != "" {
		uiToken = prior
	}
	okHost := map[string]bool{"127.0.0.1:" + itoa(port): true, "localhost:" + itoa(port): true}

	mux := http.NewServeMux()
	api := func(path string, h func(w http.ResponseWriter, r *http.Request)) {
		mux.HandleFunc("/local/api/"+path, func(w http.ResponseWriter, r *http.Request) {
			if !okHost[r.Host] {
				http.Error(w, "bad host", http.StatusForbidden)
				return
			}
			tok := r.Header.Get("X-WPR-Token")
			if tok == "" {
				tok = r.URL.Query().Get("token")
			}
			if subtle.ConstantTimeCompare([]byte(tok), []byte(uiToken)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			h(w, r)
		})
	}
	writeJSON := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(v)
	}
	state := func() map[string]any {
		a.Cfg.MaybeRotateTemp(false)
		st := a.Cfg.Get()
		pairs := make([]map[string]any, 0, len(st.Pairings))
		for _, p := range st.Pairings {
			pairs = append(pairs, map[string]any{"id": p.ID, "name": p.Name, "created": p.Created, "lastUsed": p.LastUsed})
		}
		return map[string]any{
			"id": st.DeviceID, "temp": st.TempPassword, "tempRevision": st.TempRevision, "online": a.Online(), "server": st.Server, "name": st.Name,
			"elevation": elevationMode(), "hasPerm": st.PermPassword != "", "sessions": a.VisibleSessions(), "pairings": pairs,
			"perms":    map[string]bool{"screen": native.Perm(native.PermScreen), "input": native.Perm(native.PermInput)},
			"settings": map[string]any{"tempRefresh": st.TempRefresh, "watchOnly": st.WatchOnly, "allowAsk": st.AllowAsk, "allowFiles": st.AllowFiles, "allowClipboard": st.AllowClipboard, "allowAudio": st.AllowAudio, "allowTerminal": st.AllowTerminal, "allowPower": st.AllowPower, "lockOnEnd": st.LockOnEnd, "maxFps": st.MaxFPS, "autostart": autostart.Enabled(), "autoUpdate": !st.NoAutoUpdate},
			"update":   upd.snapshot(),
			"version":  host.Version,
			"lanIPs":   host.LocalLANIPs(),
			"account":  map[string]any{"user": st.AccountUser, "linked": a.AccountLinked()},
		}
	}
	api("relays", func(w http.ResponseWriter, r *http.Request) {
		// The event stream accepts a query token. This credential-bearing API
		// requires the local application header and is never part of /state.
		if r.Header.Get("X-WPR-Token") == "" {
			http.Error(w, "local client required", http.StatusForbidden)
			return
		}
		switch r.Method {
		case http.MethodGet:
			cfg, err := a.RelaySettings.Read()
			if err != nil {
				http.Error(w, "无法读取中继设置", 500)
				return
			}
			writeJSON(w, cfg)
		case http.MethodPost:
			var next relay.Settings
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&next) != nil {
				http.Error(w, "无效的中继设置", 400)
				return
			}
			if err := next.Validate(); err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			saved, err := a.RelaySettings.Save(next)
			if errors.Is(err, relay.ErrConflict) {
				http.Error(w, err.Error(), 409)
				return
			}
			if err != nil {
				http.Error(w, "无法保存中继设置", 500)
				return
			}
			writeJSON(w, saved)
		default:
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "method not allowed", 405)
		}
	})
	api("state", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, state()) })
	api("show", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "POST required", http.StatusMethodNotAllowed)
			return
		}
		if !showUIFunc() {
			http.Error(w, "not supported", http.StatusNotImplemented)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	})
	upd.onChg = func() { uiBroadcast(host.Event{Type: "update"}) }
	// 检查更新 / 立即更新 from the settings page.
	api("update/activity", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("Accept") != "text/event-stream" {
			http.Error(w, "expected event stream", 400)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unavailable", 500)
			return
		}
		upd.controllers.Add(1)
		defer upd.controllers.Add(-1)
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, ": session active\n\n")
		flusher.Flush()
		<-r.Context().Done()
	})
	api("update/check", func(w http.ResponseWriter, r *http.Request) {
		upd.Check(false)
		writeJSON(w, upd.snapshot())
	})
	api("update/install", func(w http.ResponseWriter, r *http.Request) {
		upd.Check(true)
		writeJSON(w, upd.snapshot())
	})
	quitHost := func() {
		time.Sleep(200 * time.Millisecond)
		for _, s := range a.Sessions() {
			a.Kick(s["id"].(string))
		}
		os.Exit(0)
	}
	var restarting sync.Mutex
	api("restart-admin", func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if r.Method != http.MethodPost || r.Header.Get("X-WPR-Token") == "" || err != nil || !net.ParseIP(peer).IsLoopback() || elevationMode() != "standard" || webDir != "" {
			http.Error(w, "请从本机正式版客户端操作", http.StatusForbidden)
			return
		}
		if !restarting.TryLock() {
			http.Error(w, "已在等待管理员确认", http.StatusConflict)
			return
		}
		if err := launchElevated(dataDir, addr); err != nil {
			restarting.Unlock()
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
		go quitHost()
	})
	// 退出 (Windows/Linux have no menu-bar item): exit 0 so the supervisor stays down.
	api("quit", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST", http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
		go quitHost()
	})
	api("temp/refresh", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST required", 405)
			return
		}
		if err := a.Cfg.RotateTemp(); err != nil {
			http.Error(w, "验证码未能保存，旧码仍有效", 500)
			return
		}
		uiBroadcast(host.Event{Type: "temp-changed"})
		writeJSON(w, state())
	})
	api("settings", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Name           *string `json:"name"`
			PermPassword   *string `json:"permPassword"`
			TempRefresh    *string `json:"tempRefresh"`
			WatchOnly      *bool   `json:"watchOnly"`
			AllowAsk       *bool   `json:"allowAsk"`
			AllowFiles     *bool   `json:"allowFiles"`
			AllowClipboard *bool   `json:"allowClipboard"`
			AllowAudio     *bool   `json:"allowAudio"`
			AllowTerminal  *bool   `json:"allowTerminal"`
			AllowPower     *bool   `json:"allowPower"`
			LockOnEnd      *bool   `json:"lockOnEnd"`
			MaxFPS         *int    `json:"maxFps"`
			Server         *string `json:"server"`
			RemovePairing  *string `json:"removePairing"`
			Autostart      *bool   `json:"autostart"`
			AutoUpdate     *bool   `json:"autoUpdate"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&in) != nil {
			http.Error(w, "bad json", 400)
			return
		}
		if err := a.Cfg.Update(func(s *host.Settings) {
			if in.Name != nil {
				s.Name = strings.TrimSpace(*in.Name)
			}
			if in.PermPassword != nil {
				s.PermPassword = *in.PermPassword
			}
			if in.TempRefresh != nil {
				s.TempRefresh = *in.TempRefresh
			}
			set := func(dst *bool, v *bool) {
				if v != nil {
					*dst = *v
				}
			}
			set(&s.WatchOnly, in.WatchOnly)
			set(&s.AllowAsk, in.AllowAsk)
			set(&s.AllowFiles, in.AllowFiles)
			set(&s.AllowClipboard, in.AllowClipboard)
			set(&s.AllowAudio, in.AllowAudio)
			set(&s.AllowTerminal, in.AllowTerminal)
			set(&s.AllowPower, in.AllowPower)
			set(&s.LockOnEnd, in.LockOnEnd)
			if in.MaxFPS != nil {
				s.MaxFPS = *in.MaxFPS
			}
			if in.Server != nil && strings.HasPrefix(*in.Server, "http") {
				s.Server = *in.Server
			}
			if in.RemovePairing != nil {
				out := s.Pairings[:0]
				for _, p := range s.Pairings {
					if p.ID != *in.RemovePairing {
						out = append(out, p)
					}
				}
				s.Pairings = out
			}
		}); err != nil {
			http.Error(w, "设置保存失败", 500)
			return
		}
		if in.AutoUpdate != nil {
			a.Cfg.Update(func(s *host.Settings) { s.NoAutoUpdate = !*in.AutoUpdate })
			if *in.AutoUpdate {
				upd.Check(false)
			}
		}
		if in.Autostart != nil {
			if err := autostart.Set(*in.Autostart); err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
		}
		writeJSON(w, state())
	})
	// Saved devices (and their pairing secrets) live in the data folder, not in the
	// web view's per-origin storage, so they survive restarts and port changes.
	devPath := filepath.Join(dataDir, "devices.json")
	api("devices", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 512<<10))
			var probe []map[string]any
			if err != nil || json.Unmarshal(b, &probe) != nil {
				http.Error(w, "bad device list", 400)
				return
			}
			tmp := devPath + ".tmp"
			if os.WriteFile(tmp, b, 0o600) != nil || os.Rename(tmp, devPath) != nil {
				http.Error(w, "write failed", 500)
				return
			}
			writeJSON(w, map[string]int{"saved": len(probe)})
			return
		}
		b, err := os.ReadFile(devPath)
		if err != nil {
			b = []byte("[]")
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(b)
	})
	// Account sign-in on this device: the page derives the keys and hands the host
	// its token + access key (so the host lists itself and trusts the account).
	api("account", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			User   string `json:"user"`
			Token  string `json:"token"`
			Access string `json:"access"`
			Logout bool   `json:"logout"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&in) != nil {
			http.Error(w, "bad json", 400)
			return
		}
		a.Cfg.Update(func(s *host.Settings) {
			if in.Logout {
				s.AccountUser, s.AccountToken, s.AccountAccess = "", "", ""
			} else {
				s.AccountUser, s.AccountToken, s.AccountAccess = in.User, in.Token, in.Access
			}
		})
		a.Reconnect()
		writeJSON(w, state())
	})
	api("decide", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Session string `json:"session"`
			Accept  bool   `json:"accept"`
			View    bool   `json:"view"`
		}
		json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&in)
		a.Decide(in.Session, in.Accept, in.View)
		writeJSON(w, map[string]bool{"ok": true})
	})
	api("kick", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Session string `json:"session"`
		}
		json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&in)
		a.Kick(in.Session)
		writeJSON(w, map[string]bool{"ok": true})
	})
	api("perm", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Which int `json:"which"`
		}
		json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&in)
		native.PermRequest(in.Which)
		writeJSON(w, map[string]bool{"ok": true})
	})
	api("events", func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no streaming", 500)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		c := make(chan host.Event, 32)
		subsMu.Lock()
		subs[c] = true
		subsMu.Unlock()
		defer func() {
			subsMu.Lock()
			delete(subs, c)
			subsMu.Unlock()
		}()
		w.Write([]byte(": hi\n\n"))
		fl.Flush()
		t := time.NewTicker(20 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-t.C:
				w.Write([]byte(": ping\n\n"))
				fl.Flush()
			case e := <-c:
				b, _ := json.Marshal(e)
				w.Write([]byte("data: "))
				w.Write(b)
				w.Write([]byte("\n\n"))
				fl.Flush()
			}
		}
	})

	var static http.Handler
	if webDir != "" {
		static = http.FileServer(http.Dir(webDir))
	} else if sub, err := fs.Sub(webui.Dist, "dist"); err == nil {
		static = http.FileServer(http.FS(sub))
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !okHost[r.Host] {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		if static == nil {
			http.Error(w, "web client not built", 404)
			return
		}
		if !strings.Contains(r.URL.Path[1:], ".") { // SPA routes
			r.URL.Path = "/"
		}
		w.Header().Set("Cache-Control", "no-cache")
		static.ServeHTTP(w, r)
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)
	go func() {
		<-ctx.Done()
		srv.Close()
	}()
	u := "http://127.0.0.1:" + itoa(port) + "/?local=" + uiToken
	// A second launch reads this to show our window instead of starting another host.
	os.WriteFile(filepath.Join(dataDir, "ui.url"), []byte(u), 0o600)
	return u, nil
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

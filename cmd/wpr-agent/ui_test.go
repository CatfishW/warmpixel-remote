package main

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/CatfishW/warmpixel-remote/internal/host"
)

func TestLocalAPIShowAndShowRunning(t *testing.T) {
	origShow := showUIFunc
	origOpen := openURLFunc
	defer func() {
		showUIFunc = origShow
		openURLFunc = origOpen
	}()

	dataDir := t.TempDir()
	cfg, err := host.LoadConfig(dataDir, "https://remote.warmpix.com")
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	agent := host.NewAgent(cfg)
	upd := newUpdater(agent, dataDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var showCount atomic.Int32
	var showEnabled atomic.Bool
	showEnabled.Store(true)
	showUIFunc = func() bool {
		showCount.Add(1)
		return showEnabled.Load()
	}

	var openedURL string
	openURLFunc = func(u string) {
		openedURL = u
	}

	uiURL, err := startUI(ctx, agent, upd, "127.0.0.1:0", "", dataDir)
	if err != nil {
		t.Fatalf("startUI: %v", err)
	}
	parsed, err := url.Parse(uiURL)
	if err != nil {
		t.Fatalf("parse uiURL: %v", err)
	}
	tok := parsed.Query().Get("local")
	if tok == "" {
		t.Fatalf("missing local token in %q", uiURL)
	}
	endpoint := "http://" + parsed.Host + "/local/api/show"

	// 1. Missing token -> 401 Unauthorized.
	req, _ := http.NewRequest(http.MethodPost, endpoint, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST without token: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("without token status=%d, want 401", resp.StatusCode)
	}

	// 2. Wrong method -> 405 Method Not Allowed.
	req, _ = http.NewRequest(http.MethodGet, endpoint, nil)
	req.Header.Set("X-WPR-Token", tok)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET with token: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET status=%d, want 405", resp.StatusCode)
	}

	// 3. Wrong Host header -> 403 Forbidden (DNS-rebinding defence).
	req, _ = http.NewRequest(http.MethodPost, endpoint, nil)
	req.Host = "evil.example:47470"
	req.Header.Set("X-WPR-Token", tok)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST bad host: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad host status=%d, want 403", resp.StatusCode)
	}

	// 4. showRunning hits POST /local/api/show and raises without calling openURL.
	if !showRunning(dataDir) {
		t.Fatal("showRunning returned false for live local UI")
	}
	if got := showCount.Load(); got != 1 {
		t.Fatalf("showUIFunc called %d times, want 1", got)
	}
	if openedURL != "" {
		t.Fatalf("openURL unexpectedly called with %q", openedURL)
	}

	// 5. When platformShowUI reports unsupported (501), showRunning falls back to openURL.
	showEnabled.Store(false)
	if !showRunning(dataDir) {
		t.Fatal("showRunning returned false on fallback")
	}
	if got := showCount.Load(); got != 2 {
		t.Fatalf("showUIFunc called %d times, want 2", got)
	}
	if openedURL != uiURL {
		t.Fatalf("fallback openURL=%q, want %q", openedURL, uiURL)
	}

	// 6. When server is stopped (unreachable), showRunning falls back to openURL.
	openedURL = ""
	cancel()
	if !showRunning(dataDir) {
		t.Fatal("showRunning returned false when server stopped")
	}
	if openedURL != uiURL {
		t.Fatalf("unreachable fallback openURL=%q, want %q", openedURL, uiURL)
	}

	// 7. Reject non-loopback ui.url entries.
	openedURL = ""
	badDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(badDir, "ui.url"), []byte("https://evil.example/?local=abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	if showRunning(badDir) {
		t.Fatal("showRunning accepted non-loopback URL")
	}
	if openedURL != "" {
		t.Fatalf("openURL called for non-loopback URL: %q", openedURL)
	}
}

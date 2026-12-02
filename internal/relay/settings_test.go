package relay

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/pion/webrtc/v4"
)

func TestSavedRoute(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	cfg, e := s.Read()
	if e != nil || !cfg.Fallback || cfg.Active != "" {
		t.Fatal(e, cfg.Active)
	}
	cfg.Nodes = append(cfg.Nodes, Node{ID: "home", Name: "Home", Kind: "turn", Address: "turns:[2001:db8::1]:5349?transport=tcp", Username: "user", Password: "test-only"})
	cfg.Active = "home"
	next, e := s.Save(cfg)
	if e != nil {
		t.Fatal(e)
	}
	if next.Revision != 1 {
		t.Fatal("wrong revision")
	}
	if _, e = s.Save(cfg); !errors.Is(e, ErrConflict) {
		t.Fatal("stale update was accepted")
	}
	saved, e := NewStore(dir).Read()
	if e != nil || saved.Nodes[0].Password != "test-only" || saved.Active != "home" {
		t.Fatal("settings did not survive reopen")
	}
	st, _ := os.Stat(filepath.Join(dir, "personal-relays.json"))
	if runtime.GOOS != "windows" && st.Mode().Perm()&0077 != 0 {
		t.Fatal("settings readable by other users")
	}
	next.Nodes = nil
	if _, e = s.Save(next); e == nil {
		t.Fatal("invalid active node accepted")
	}
}
func TestTurnURIs(t *testing.T) {
	for _, u := range []string{"turn:relay.example:3478?transport=udp", "turn:relay.example:80?transport=tcp", "turns:[2001:db8::1]:5349"} {
		if !validTurn(u) {
			t.Errorf("rejected %s", u)
		}
	}
	for _, u := range []string{"https://relay.example", "turn:user@relay.example", "turn:host:-2", "turn:host:65536", "turns:host?transport=udp", "turn:host:3478/path", "turn:host?secret=hidden"} {
		if validTurn(u) {
			t.Errorf("accepted invalid URI %s", u)
		}
	}
}
func TestUnavailableDirectoryPolicies(t *testing.T) {
	cfg := Defaults()
	cfg.Nodes = []Node{{ID: "office", Name: "Office", Kind: "warmpixel", Address: "http://127.0.0.1:1"}}
	cfg.Active = "office"
	cfg.Force = true
	system := []webrtc.ICEServer{{URLs: []string{"turn:system.example:3478"}, Username: "qa", Credential: "test"}}
	route, e := Resolve(context.Background(), cfg, system)
	if e != nil || !route.UsedFallback || route.Servers[0].URLs[0] != system[0].URLs[0] {
		t.Fatal("fallback lost")
	}
	cfg.Fallback = false
	if _, e = Resolve(context.Background(), cfg, system); !errors.Is(e, ErrUnavailable) {
		t.Fatal("strict route failed open")
	}
	cfg.Force = false
	route, e = Resolve(context.Background(), cfg, system)
	if e != nil || len(route.Servers) != 0 {
		t.Fatal("direct-only route leaked a system server")
	}
}

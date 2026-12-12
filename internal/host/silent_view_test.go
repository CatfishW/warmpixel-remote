package host

import (
	"testing"
)

func TestSilentViewOnlySessionsHiddenFromUI(t *testing.T) {
	cfg, err := LoadConfig(t.TempDir(), "https://remote.warmpix.com")
	if err != nil {
		t.Fatal(err)
	}
	_ = cfg.Update(func(s *Settings) {
		s.TempRefresh = "session"
	})
	origTemp := cfg.Get().TempPassword
	a := NewAgent(cfg)

	viewSess := &Session{a: a, id: "view-1", name: "Watcher", caps: caps{View: true}}
	ctlSess := &Session{a: a, id: "ctl-1", name: "Controller", caps: caps{View: false}}

	a.mu.Lock()
	a.sessions[viewSess.id] = viewSess
	a.sessions[ctlSess.id] = ctlSess
	a.mu.Unlock()

	if got := len(a.Sessions()); got != 2 {
		t.Fatalf("Sessions() = %d, want 2", got)
	}
	if got := a.ControlSessionCount(); got != 1 {
		t.Fatalf("ControlSessionCount() = %d, want 1", got)
	}
	vis := a.VisibleSessions()
	if len(vis) != 1 || vis[0]["id"] != "ctl-1" {
		t.Fatalf("VisibleSessions() = %#v, want only ctl-1", vis)
	}

	// Ending the view-only session must emit View: true and must NOT rotate the temp code.
	a.sessionEnded(viewSess)
	select {
	case ev := <-a.Events:
		if ev.Type != "session-end" || !ev.View || ev.Session != "view-1" {
			t.Fatalf("unexpected event: %+v", ev)
		}
	default:
		t.Fatal("expected session-end event")
	}
	if got := cfg.Get().TempPassword; got != origTemp {
		t.Fatalf("temp password rotated on view-only disconnect: got %q, want %q", got, origTemp)
	}
	if got := a.ControlSessionCount(); got != 1 {
		t.Fatalf("ControlSessionCount() after view end = %d, want 1", got)
	}

	// Ending the last interactive control session rotates the temp code as configured.
	a.sessionEnded(ctlSess)
	if got := cfg.Get().TempPassword; got == origTemp {
		t.Fatalf("expected temp password rotation after interactive control session ended")
	}
}

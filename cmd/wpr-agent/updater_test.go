package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/host"
)

func TestLoadUpdated(t *testing.T) {
	old := host.Version
	host.Version = "0.2.1"
	defer func() { host.Version = old }()

	// Installed by an updater that kept no record: the package is still there.
	d := t.TempDir()
	os.MkdirAll(filepath.Join(d, "updates"), 0o700)
	os.WriteFile(filepath.Join(d, "updates", "pkg-0.2.1"+pkgExt()), []byte("x"), 0o600)
	u := &updater{dataDir: d}
	u.loadUpdated()
	if u.updatedAt == 0 || u.updatedFrom != "" {
		t.Fatalf("pkg case: at=%d from=%q", u.updatedAt, u.updatedFrom)
	}
	// The record survives the next restart (after cleanup removed the package).
	cleanupUpdateLeftovers(d)
	u = &updater{dataDir: d}
	u.loadUpdated()
	if u.updatedAt == 0 {
		t.Fatal("record not kept")
	}

	// Record written by this build's updater.
	d = t.TempDir()
	b, _ := json.Marshal(installRecord{From: "0.2.0", To: "0.2.1", At: time.Now().Unix()})
	os.WriteFile(filepath.Join(d, "last-update.json"), b, 0o600)
	u = &updater{dataDir: d}
	u.loadUpdated()
	if u.updatedFrom != "0.2.0" {
		t.Fatalf("from=%q", u.updatedFrom)
	}

	// Old record, or a failed install (record names another version): nothing.
	for _, r := range []installRecord{{From: "0.2.0", To: "0.2.1", At: time.Now().Add(-100 * time.Hour).Unix()}, {From: "0.2.1", To: "0.2.2", At: time.Now().Unix()}} {
		d = t.TempDir()
		b, _ = json.Marshal(r)
		os.WriteFile(filepath.Join(d, "last-update.json"), b, 0o600)
		u = &updater{dataDir: d}
		u.loadUpdated()
		if u.updatedAt != 0 {
			t.Fatalf("%+v: should not report", r)
		}
	}
}

func TestProbeNew(t *testing.T) {
	old := probeWaits
	probeWaits = []time.Duration{0, 10 * time.Millisecond}
	defer func() { probeWaits = old }()
	d := t.TempDir()
	script := func(name, body string) string {
		p := filepath.Join(d, name)
		os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755)
		return p
	}
	if err := probeNew(script("good", `[ "$1" = -version ] && echo 0.2.2`), "0.2.2"); err != nil {
		t.Fatalf("good: %v", err)
	}
	if err := probeNew(script("wrong", "echo 0.2.1"), "0.2.2"); err == nil {
		t.Fatal("wrong version accepted")
	}
	if err := probeNew(script("crash", "exit 3"), "0.2.2"); err == nil {
		t.Fatal("crashing build accepted")
	}
	if err := probeNew(filepath.Join(d, "missing"), "0.2.2"); err == nil {
		t.Fatal("missing build accepted")
	}
	// Refused on the first try, allowed on the second (Windows reputation lookup).
	flag := filepath.Join(d, "tried")
	if err := probeNew(script("flaky", `[ -f `+flag+` ] && echo 0.2.2 && exit 0; touch `+flag+`; exit 1`), "0.2.2"); err != nil {
		t.Fatalf("flaky: %v", err)
	}
}

func TestUpdateCadence(t *testing.T) {
	for failures, want := range map[int]time.Duration{0: 12 * time.Minute, 1: time.Minute, 2: 2 * time.Minute, 4: 4 * time.Minute, 50: 4 * time.Minute} {
		if got := nextUpdateInterval(failures); got != want {
			t.Errorf("%d failed checks: got %v, want %v", failures, got, want)
		}
	}
}

func TestUpdaterWaitForIdleControllerGatingAndRecheck(t *testing.T) {
	origGrace, origPoll, origMax := idleGrace, idlePoll, idleWaitMax
	idleGrace = 35 * time.Millisecond
	idlePoll = 10 * time.Millisecond
	idleWaitMax = 250 * time.Millisecond
	t.Cleanup(func() {
		idleGrace, idlePoll, idleWaitMax = origGrace, origPoll, origMax
	})

	// 1. Active controller session blocks install; closing it lets idleGrace complete.
	u := newUpdater(nil, t.TempDir())
	u.controllers.Store(1)
	type res struct{ doInstall, recheck bool }
	ch := make(chan res, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		doInstall, recheck := u.waitForIdle(ctx, false)
		ch <- res{doInstall, recheck}
	}()
	select {
	case r := <-ch:
		t.Fatalf("installed prematurely while controller session active: %+v", r)
	case <-time.After(60 * time.Millisecond):
	}
	u.controllers.Store(0)
	select {
	case r := <-ch:
		if !r.doInstall || r.recheck {
			t.Fatalf("expected doInstall=true recheck=false after idleGrace, got %+v", r)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for idle install after controller disconnected")
	}

	// 2. Manual Check(false) while busy triggers recheck; Check(true) overrides even buffered Check(false).
	u2 := newUpdater(nil, t.TempDir())
	u2.controllers.Store(1)
	ch2 := make(chan res, 1)
	go func() {
		doInstall, recheck := u2.waitForIdle(ctx, false)
		ch2 <- res{doInstall, recheck}
	}()
	time.Sleep(20 * time.Millisecond)
	u2.Check(false)
	select {
	case r := <-ch2:
		if r.doInstall || !r.recheck {
			t.Fatalf("expected manual check while busy to return recheck=true, got %+v", r)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out on manual check recheck")
	}

	u3 := newUpdater(nil, t.TempDir())
	u3.controllers.Store(1)
	u3.Check(false)
	u3.Check(true) // must upgrade buffered Check(false)
	doInstall, recheck := u3.waitForIdle(ctx, false)
	if !doInstall || recheck {
		t.Fatalf("expected Check(true) to force immediate install, got doInstall=%v recheck=%v", doInstall, recheck)
	}

	// 3. Staying busy past idleWaitMax returns recheck=true instead of waiting forever on a stale version.
	idleWaitMax = 55 * time.Millisecond
	u4 := newUpdater(nil, t.TempDir())
	u4.controllers.Store(1)
	doInstall, recheck = u4.waitForIdle(ctx, false)
	if doInstall || !recheck {
		t.Fatalf("expected idleWaitMax timeout to trigger recheck=true, got doInstall=%v recheck=%v", doInstall, recheck)
	}
}

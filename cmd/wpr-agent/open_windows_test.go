package main

import (
	"testing"
	"time"
)

func TestIsWarmpixelAppWindow(t *testing.T) {
	const selfPID = uint32(1000)
	tests := []struct {
		name         string
		className    string
		title        string
		visible      bool
		hasOwner     bool
		isToolWindow bool
		pid          uint32
		want         bool
	}{
		{
			name:      "exact edge app window",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote",
			visible:   true,
			pid:       4242,
			want:      true,
		},
		{
			name:      "trimmed title matches",
			className: "Chrome_WidgetWin_1",
			title:     "  Warmpixel Remote \t\n",
			visible:   true,
			pid:       4242,
			want:      true,
		},
		{
			name:      "regular edge browser tab rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote - Personal - Microsoft Edge",
			visible:   true,
			pid:       4242,
			want:      false,
		},
		{
			name:      "regular chrome browser tab rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote - Google Chrome",
			visible:   true,
			pid:       4242,
			want:      false,
		},
		{
			name:      "non-chromium class rejected",
			className: "WarmpixelRemoteMainWnd",
			title:     "Warmpixel Remote",
			visible:   true,
			pid:       4242,
			want:      false,
		},
		{
			name:      "hidden window rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote",
			visible:   false,
			pid:       4242,
			want:      false,
		},
		{
			name:      "owned popup window rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote",
			visible:   true,
			hasOwner:  true,
			pid:       4242,
			want:      false,
		},
		{
			name:         "tool window rejected",
			className:    "Chrome_WidgetWin_1",
			title:        "Warmpixel Remote",
			visible:      true,
			isToolWindow: true,
			pid:          4242,
			want:         false,
		},
		{
			name:      "own pid rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote",
			visible:   true,
			pid:       selfPID,
			want:      false,
		},
		{
			name:      "zero pid rejected",
			className: "Chrome_WidgetWin_1",
			title:     "Warmpixel Remote",
			visible:   true,
			pid:       0,
			want:      false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := isWarmpixelAppWindow(tc.className, tc.title, tc.visible, tc.hasOwner, tc.isToolWindow, tc.pid, selfPID)
			if got != tc.want {
				t.Fatalf("isWarmpixelAppWindow(%q, %q, vis=%v, owner=%v, tool=%v, pid=%d) = %v, want %v",
					tc.className, tc.title, tc.visible, tc.hasOwner, tc.isToolWindow, tc.pid, got, tc.want)
			}
		})
	}
}

func TestOpenURLDedupAndCooldown(t *testing.T) {
	origFocus := focusWindowFunc
	origLaunch := launchBrowserFunc
	origNow := nowFunc
	origLast := lastLaunch
	defer func() {
		focusWindowFunc = origFocus
		launchBrowserFunc = origLaunch
		nowFunc = origNow
		lastLaunch = origLast
	}()

	now := time.Unix(1_700_000_000, 0)
	nowFunc = func() time.Time { return now }
	lastLaunch = time.Time{}

	focused := true
	focusCalls := 0
	launchCalls := 0
	focusWindowFunc = func() bool {
		focusCalls++
		return focused
	}
	launchBrowserFunc = func(string) {
		launchCalls++
	}

	// Existing app window found: focus only, never spawn.
	openURL("http://127.0.0.1:47470/?local=tok")
	if focusCalls != 1 || launchCalls != 0 {
		t.Fatalf("existing window: focus=%d launch=%d, want 1/0", focusCalls, launchCalls)
	}

	// No existing window: cold launch once, then suppress duplicates during cooldown.
	focused = false
	openURL("http://127.0.0.1:47470/?local=tok")
	if launchCalls != 1 {
		t.Fatalf("first cold launch=%d, want 1", launchCalls)
	}
	now = now.Add(500 * time.Millisecond)
	openURL("http://127.0.0.1:47470/?local=tok")
	now = now.Add(1500 * time.Millisecond)
	openURL("http://127.0.0.1:47470/?local=tok")
	if launchCalls != 1 {
		t.Fatalf("within cooldown launch=%d, want 1", launchCalls)
	}

	// After cooldown expires, a fresh launch is allowed.
	now = now.Add(openUICooldown)
	openURL("http://127.0.0.1:47470/?local=tok")
	if launchCalls != 2 {
		t.Fatalf("after cooldown launch=%d, want 2", launchCalls)
	}
}

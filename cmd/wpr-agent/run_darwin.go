package main

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/autostart"
	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/native"
)

func init() { runtime.LockOSThread() }

// prelaunch: a copy started from Finder / Launchpad hands the run over to the
// LaunchAgent, so launchd restarts the app if it ever crashes. The window the
// user asked for is passed on through a short-lived flag file.
func prelaunch(dataDir string, open *bool) {
	flagFile := filepath.Join(dataDir, ".open-window")
	if autostart.Managed() {
		if fi, err := os.Stat(flagFile); err == nil {
			os.Remove(flagFile)
			if time.Since(fi.ModTime()) < time.Minute {
				*open = true
			}
		}
		return
	}
	if os.Getenv("WPR_NO_HANDOFF") == "1" || os.Getenv("WPR_ALLOW_MULTI") == "1" || bundlePath() == "" || instanceRunning() {
		return
	}
	cfg, err := host.LoadConfig(dataDir, defaultServer)
	if err != nil {
		return
	}
	ensureAutostart(cfg)
	if !autostart.Enabled() {
		return
	}
	if *open {
		os.WriteFile(flagFile, nil, 0o600)
	}
	if err := autostart.Handoff(); err != nil {
		log.Printf("autostart: %v — running unmanaged", err)
		os.Remove(flagFile)
		return
	}
	os.Exit(0)
}

// openURL on macOS: re-activating the app makes the running copy show its window.
func openURL(string) { exec.Command("open", "-b", "com.warmpixel.remote").Start() }

// runMain runs AppKit on the main thread: the app window (WKWebView on the local
// UI) plus the menu-bar item. Without a UI it just runs the event loop.
func runMain(uiURL string, open bool) {
	if uiURL == "" {
		native.RunMainLoop()
		return
	}
	native.AppRun(uiURL, open)
}

func platformStatus(st host.Settings, online bool) {
	native.AppStatus(formatID(st.DeviceID), st.TempPassword, online)
}

func platformNotify(title, body string) { native.AppNotify(title, body) }

func platformSessions(n int, online bool) { native.AppSessions(n, online) }

func platformStop() {}

func platformShowUI() bool {
	openURL("")
	return true
}

//go:build windows

package main

import (
	"runtime"

	"github.com/CatfishW/warmpixel-remote/internal/host"
	"github.com/CatfishW/warmpixel-remote/internal/native"
)

func init() { runtime.LockOSThread() }

// prelaunch: Windows runs the host under a small supervisor (crash and
// post-update restarts); this returns in the supervised child.
func prelaunch(dataDir string, open *bool) { maybeSupervise() }

// runMain runs the Windows system tray and native WebView2 desktop shell on the
// locked main thread. If WebView2 is unavailable, tray/show actions fall back
// to openURL. Without a UI it stays headless.
func runMain(uiURL string, open bool) {
	if uiURL == "" {
		select {}
	}
	native.WinTrayRun(uiURL, open, func() {
		openURL(uiURL)
	})
}

func platformShowUI() bool {
	return native.WinTrayShowUI()
}

func platformStatus(st host.Settings, online bool) {
	native.WinTrayStatus(formatID(st.DeviceID), st.TempPassword, online)
}

func platformNotify(title, body string) {
	native.WinTrayNotify(title, body)
}

func platformSessions(n int, online bool) {
	native.WinTraySessions(n, online)
}

func platformStop() {
	native.WinTrayStop()
}

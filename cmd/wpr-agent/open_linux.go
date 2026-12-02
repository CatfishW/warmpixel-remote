package main

import (
	"os"
	"os/exec"
	"path/filepath"
)

// openURL shows the UI as an app window (Chromium/Chrome --app), else xdg-open.
func openURL(u string) {
	home, _ := os.UserHomeDir()
	profile := filepath.Join(home, ".config", "warmpixel-remote", "ui-profile")
	for _, b := range []string{"chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"} {
		if p, err := exec.LookPath(b); err == nil {
			if exec.Command(p, "--app="+u, "--user-data-dir="+profile, "--window-size=1120,760", "--no-first-run").Start() == nil {
				return
			}
		}
	}
	exec.Command("xdg-open", u).Start()
}

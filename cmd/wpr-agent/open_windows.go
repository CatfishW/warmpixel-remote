package main

import (
	"os"
	"os/exec"
	"path/filepath"
)

// openURL shows the UI as an app window (Edge/Chrome --app), else the default browser.
func openURL(u string) {
	cands := []string{
		filepath.Join(os.Getenv("ProgramFiles(x86)"), `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(os.Getenv("ProgramFiles"), `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(os.Getenv("ProgramFiles"), `Google\Chrome\Application\chrome.exe`),
		filepath.Join(os.Getenv("LocalAppData"), `Google\Chrome\Application\chrome.exe`),
	}
	profile := filepath.Join(os.Getenv("LocalAppData"), "Warmpixel Remote", "ui-profile")
	for _, c := range cands {
		if _, err := os.Stat(c); err == nil {
			if exec.Command(c, "--app="+u, "--user-data-dir="+profile, "--window-size=1120,760", "--no-first-run").Start() == nil {
				return
			}
		}
	}
	exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
}

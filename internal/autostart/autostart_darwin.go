package autostart

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

// Label of the LaunchAgent. launchd starts the app at login and restarts it
// whenever it exits unsuccessfully (crash, kill); "退出" exits 0 and stays quit.
const Label = "com.warmpixel.remote.agent"

func plistPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", Label+".plist")
}

func Enabled() bool {
	_, err := os.Stat(plistPath())
	return err == nil
}

func domain() string { return fmt.Sprintf("gui/%d", os.Getuid()) }

func Set(on bool) error {
	p := plistPath()
	if !on {
		exec.Command("launchctl", "bootout", domain()+"/"+Label).Run()
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	os.MkdirAll(filepath.Dir(p), 0o755)
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key><array><string>%s</string><string>-open=false</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
`, Label, exe())
	if old, err := os.ReadFile(p); err == nil && string(old) == plist {
		return nil
	}
	// Takes effect the next time launchd loads it (login, or Handoff). Never
	// bootout here: the caller may itself be the running launchd job.
	return os.WriteFile(p, []byte(plist), 0o644)
}

// Managed reports whether this process was started by the LaunchAgent.
func Managed() bool { return os.Getenv("XPC_SERVICE_NAME") == Label }

// Handoff starts the app under launchd (so a crash is restarted) instead of in
// this process. Returns nil when launchd took over and this process should exit.
func Handoff() error {
	if err := exec.Command("launchctl", "print", domain()+"/"+Label).Run(); err != nil {
		// Not loaded yet: bootstrap loads it and RunAtLoad starts it.
		if out, err := exec.Command("launchctl", "bootstrap", domain(), plistPath()).CombinedOutput(); err != nil {
			return fmt.Errorf("launchctl bootstrap: %v: %s", err, out)
		}
		return nil
	}
	if out, err := exec.Command("launchctl", "kickstart", domain()+"/"+Label).CombinedOutput(); err != nil {
		return fmt.Errorf("launchctl kickstart: %v: %s", err, out)
	}
	return nil
}

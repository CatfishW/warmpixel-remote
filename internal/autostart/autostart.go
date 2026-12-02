// Package autostart registers the agent to start at login (unattended access).
package autostart

import "os"

// exe returns the path to launch: the .app bundle executable on macOS, the binary elsewhere.
func exe() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	return p
}

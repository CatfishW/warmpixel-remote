package autostart

import (
	"os"
	"path/filepath"
)

func desktopPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "autostart", "warmpixel-remote.desktop")
}

func Enabled() bool {
	_, err := os.Stat(desktopPath())
	return err == nil
}

func Set(on bool) error {
	p := desktopPath()
	if !on {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	os.MkdirAll(filepath.Dir(p), 0o755)
	return os.WriteFile(p, []byte("[Desktop Entry]\nType=Application\nName=Warmpixel Remote\nExec=\""+exe()+"\" -open=false\nX-GNOME-Autostart-enabled=true\n"), 0o644)
}

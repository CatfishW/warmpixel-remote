package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func canSelfUpdate() error {
	exe := currentExe()
	if exe == "" {
		return errors.New("找不到程序路径")
	}
	f, err := os.CreateTemp(filepath.Dir(exe), ".wpr-write-test-")
	if err != nil {
		return fmt.Errorf("没有写入 %s 的权限，请手动更新", filepath.Dir(exe))
	}
	f.Close()
	os.Remove(f.Name())
	return nil
}

// installAndRestart swaps the executable at the same path (Windows lets a
// running .exe be renamed, not overwritten), so the firewall rule and the
// start-at-login entry keep pointing at it, then restarts into the new build.
func installAndRestart(pkg, version string) error {
	if err := canSelfUpdate(); err != nil {
		return err
	}
	exe := currentExe()
	tmp := strings.TrimSuffix(exe, ".exe") + ".new.exe" // .exe so Windows judges it as it will the real one
	if err := copyFile(pkg, tmp); err != nil {
		os.Remove(tmp)
		return err
	}
	// Before touching the running exe: make sure Windows lets the new one start
	// (Smart App Control blocked a fresh build once) and that it is the right build.
	if err := probeNew(tmp, version); err != nil {
		os.Remove(tmp)
		return err
	}
	old := exe + ".old"
	if os.Remove(old) != nil && fileExists(old) {
		old = exe + ".old-" + time.Now().Format("20060102150405") // still mapped by the supervisor
	}
	if err := os.Rename(exe, old); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Rename(old, exe)
		return err
	}
	if os.Getenv("WPR_CHILD") == "1" {
		platformStop()
		os.Exit(exitRestart)
	}
	cmd := exec.Command(exe, restartArgs()...)
	cmd.Env = append(os.Environ(), "WPR_WAIT_SINGLE=1")
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("重启失败: %v", err)
	}
	platformStop()
	os.Exit(0)
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func cleanupPlatform() {
	exe := currentExe()
	if exe == "" {
		return
	}
	os.Remove(exe + ".new")
	os.Remove(strings.TrimSuffix(exe, ".exe") + ".new.exe")
	olds, _ := filepath.Glob(exe + ".old*")
	for _, o := range olds {
		os.Remove(o) // fails harmlessly while the supervisor still runs from it
	}
}

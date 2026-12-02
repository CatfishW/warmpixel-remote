package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// bundlePath is the .app this process runs from ("" for a bare dev binary).
func bundlePath() string {
	exe := currentExe()
	macos := filepath.Dir(exe)
	contents := filepath.Dir(macos)
	app := filepath.Dir(contents)
	if filepath.Base(macos) == "MacOS" && filepath.Base(contents) == "Contents" && strings.HasSuffix(app, ".app") {
		return app
	}
	return ""
}

func canSelfUpdate() error {
	app := bundlePath()
	if app == "" {
		return errors.New("开发版（未以 .app 运行），请手动更新")
	}
	if unix.Access(filepath.Dir(app), unix.W_OK) != nil {
		return fmt.Errorf("没有写入 %s 的权限，请手动更新", filepath.Dir(app))
	}
	return nil
}

func codesignInfo(path string) (team, ident string) {
	out, _ := exec.Command("codesign", "-dv", "--verbose=2", path).CombinedOutput()
	for _, l := range strings.Split(string(out), "\n") {
		if v, ok := strings.CutPrefix(l, "TeamIdentifier="); ok {
			team = strings.TrimSpace(v)
		}
		if v, ok := strings.CutPrefix(l, "Identifier="); ok {
			ident = strings.TrimSpace(v)
		}
	}
	return
}

// installAndRestart unpacks the new .app next to the running one, checks that it
// carries a valid signature from the same team and bundle id, swaps the bundles
// and execs the new binary in place (same PID, so launchd keeps managing it;
// same signing identity, so screen-recording / accessibility grants carry over).
func installAndRestart(pkg, version string) error {
	if err := canSelfUpdate(); err != nil {
		return err
	}
	app := bundlePath()
	tmp, err := os.MkdirTemp(filepath.Dir(app), ".wpr-update-")
	if err != nil {
		return err
	}
	fail := func(err error) error { os.RemoveAll(tmp); return err }
	if out, err := exec.Command("ditto", "-x", "-k", pkg, tmp).CombinedOutput(); err != nil {
		return fail(fmt.Errorf("解压: %v %s", err, out))
	}
	apps, _ := filepath.Glob(filepath.Join(tmp, "*.app"))
	if len(apps) != 1 {
		return fail(errors.New("更新包里没有 .app"))
	}
	newApp := apps[0]
	if out, err := exec.Command("codesign", "--verify", "--deep", "--strict", newApp).CombinedOutput(); err != nil {
		return fail(fmt.Errorf("签名校验失败: %s", strings.TrimSpace(string(out))))
	}
	curTeam, curID := codesignInfo(app)
	newTeam, newID := codesignInfo(newApp)
	if curTeam == "" || newTeam != curTeam || newID != curID {
		return fail(fmt.Errorf("签名身份不一致（%s/%s → %s/%s）", curTeam, curID, newTeam, newID))
	}
	exeName := filepath.Base(currentExe())
	newExe := filepath.Join(app, "Contents", "MacOS", exeName)
	if _, err := os.Stat(filepath.Join(newApp, "Contents", "MacOS", exeName)); err != nil {
		return fail(errors.New("新版本缺少主程序"))
	}
	if err := probeNew(filepath.Join(newApp, "Contents", "MacOS", exeName), version); err != nil {
		return fail(err)
	}
	old := filepath.Join(tmp, "previous.app")
	if err := os.Rename(app, old); err != nil {
		return fail(err)
	}
	if err := os.Rename(newApp, app); err != nil {
		os.Rename(old, app)
		return fail(err)
	}
	// tmp (with the previous bundle) is removed by the new process on start.
	err = syscall.Exec(newExe, append([]string{newExe}, restartArgs()...), os.Environ())
	// exec failed: put the old bundle back so the app keeps working.
	os.Rename(app, filepath.Join(tmp, "failed.app"))
	os.Rename(old, app)
	return fail(fmt.Errorf("重启失败: %v", err))
}

func cleanupPlatform() {
	app := bundlePath()
	if app == "" {
		return
	}
	dirs, _ := filepath.Glob(filepath.Join(filepath.Dir(app), ".wpr-update-*"))
	for _, d := range dirs {
		os.RemoveAll(d)
	}
}

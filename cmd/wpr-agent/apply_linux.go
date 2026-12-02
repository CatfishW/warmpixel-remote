package main

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

func canSelfUpdate() error {
	exe := currentExe()
	if exe == "" {
		return errors.New("找不到程序路径")
	}
	if unix.Access(filepath.Dir(exe), unix.W_OK) != nil {
		return fmt.Errorf("没有写入 %s 的权限，请手动更新", filepath.Dir(exe))
	}
	return nil
}

// installAndRestart replaces the binary from the release tarball (atomic rename;
// the running image stays valid) and restarts into it: via the supervisor when
// there is one, else by exec in place (same PID — what systemd expects).
func installAndRestart(pkg, version string) error {
	if err := canSelfUpdate(); err != nil {
		return err
	}
	exe := currentExe()
	f, err := os.Open(pkg)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	tmp := exe + ".new"
	found := false
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg || path.Base(h.Name) != "warmpixel-remote" {
			continue
		}
		out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, io.LimitReader(tr, 256<<20))
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			os.Remove(tmp)
			return err
		}
		found = true
		break
	}
	if !found {
		return errors.New("更新包里没有 warmpixel-remote")
	}
	// A build for another distro may lack a shared library here: check it runs first.
	if err := probeNew(tmp, version); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Remove(tmp)
		return err
	}
	if os.Getenv("WPR_CHILD") == "1" {
		os.Exit(exitRestart)
	}
	err = syscall.Exec(exe, append([]string{exe}, restartArgs()...), os.Environ())
	return fmt.Errorf("重启失败: %v", err)
}

func cleanupPlatform() {
	if exe := currentExe(); exe != "" {
		os.Remove(exe + ".new")
	}
}

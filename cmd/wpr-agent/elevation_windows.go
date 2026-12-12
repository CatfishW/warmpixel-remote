package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

const readyPrefix = `Local\WarmpixelElevation-`

func elevationMode() string {
	if windows.GetCurrentProcessToken().IsElevated() {
		return "admin"
	}
	return "standard"
}

// Only the local settings UI can request a restart. Never accept a command,
// path or arguments from the HTTP request. Keep the running host on UAC cancel.
func launchElevated(dataDir, addr string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	var nonce [16]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return err
	}
	name := readyPrefix + hex.EncodeToString(nonce[:])
	ready, err := windows.CreateEvent(nil, 1, 0, windows.StringToUTF16Ptr(name))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ready)
	args := windows.ComposeCommandLine([]string{"elevated-start", name, user.User.Sid.String(), "-data=" + dir, "-ui=" + addr})
	err = windows.ShellExecute(0, windows.StringToUTF16Ptr("runas"), windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(args), nil, windows.SW_SHOWNORMAL)
	if err != nil {
		return errors.New("未获得本机管理员授权，原会话已保留")
	}
	if result, err := windows.WaitForSingleObject(ready, 10000); err != nil || result != windows.WAIT_OBJECT_0 {
		return errors.New("管理员进程未就绪，请使用同一 Windows 账号。原会话已保留")
	}
	return nil
}

// Strip the one-use handshake before starting the supervisor. The replacement
// waits for the old instance mutex, including when launched during an update.
func prepareElevation() {
	if len(os.Args) < 2 || os.Args[1] != "elevated-start" {
		return
	}
	if len(os.Args) != 6 || elevationMode() != "admin" {
		os.Exit(1)
	}
	name := os.Args[2]
	if len(name) != len(readyPrefix)+32 || name[:len(readyPrefix)] != readyPrefix {
		os.Exit(1)
	}
	if _, err := hex.DecodeString(name[len(readyPrefix):]); err != nil {
		os.Exit(1)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user.User.Sid.String() != os.Args[3] {
		os.Exit(1)
	}
	ready, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, windows.StringToUTF16Ptr(name))
	if err != nil {
		os.Exit(1)
	}
	os.Args = append(os.Args[:1], os.Args[4:]...)
	os.Setenv("WPR_WAIT_SINGLE", "1")
	if windows.SetEvent(ready) != nil {
		os.Exit(1)
	}
	windows.CloseHandle(ready)
}

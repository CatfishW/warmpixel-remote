//go:build darwin || linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

var instanceLock *os.File

// acquireSingleInstance keeps one host per user: two hosts would fight over
// screen capture (ScreenCaptureKit fails with -3805 for the second one).
func acquireSingleInstance() bool {
	if os.Getenv("WPR_ALLOW_MULTI") == "1" {
		return true
	}
	p := filepath.Join(os.TempDir(), fmt.Sprintf("warmpixel-remote-host-%d.lock", os.Getuid()))
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return true
	}
	if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		f.Close()
		return false
	}
	instanceLock = f
	return true
}

// instanceRunning reports whether another host holds the lock (without taking it).
func instanceRunning() bool {
	if instanceLock != nil {
		return false
	}
	p := filepath.Join(os.TempDir(), fmt.Sprintf("warmpixel-remote-host-%d.lock", os.Getuid()))
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false
	}
	defer f.Close()
	if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return true
	}
	syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false
}

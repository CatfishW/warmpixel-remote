package main

import (
	"os"

	"golang.org/x/sys/windows"
)

var instanceMutex windows.Handle

// acquireSingleInstance keeps one host per user session (named mutex).
func acquireSingleInstance() bool {
	if os.Getenv("WPR_ALLOW_MULTI") == "1" {
		return true
	}
	name, _ := windows.UTF16PtrFromString(`Local\WarmpixelRemoteHost`)
	h, err := windows.CreateMutex(nil, false, name)
	if err == windows.ERROR_ALREADY_EXISTS {
		if h != 0 {
			windows.CloseHandle(h)
		}
		return false
	}
	instanceMutex = h
	return true
}

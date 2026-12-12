package main

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"testing"

	"golang.org/x/sys/windows"
)

// Exercise the receiving side without requesting elevation or restarting a host.
func TestElevationHandoff(t *testing.T) {
	if os.Getenv("WPR_HANDOFF_TEST") == "1" {
		os.Args = append([]string{os.Args[0]}, os.Args[3:]...)
		prepareElevation()
		if len(os.Args) != 3 || os.Args[1] != "-data=C:\\test path" || os.Args[2] != "-ui=127.0.0.1:0" || os.Getenv("WPR_WAIT_SINGLE") != "1" {
			t.Fatal(os.Args)
		}
		return
	}
	if elevationMode() != "admin" {
		t.Skip("requires an already elevated test process")
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	for _, same := range []bool{false, true} {
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			t.Fatal(err)
		}
		name := readyPrefix + hex.EncodeToString(nonce[:])
		ready, err := windows.CreateEvent(nil, 1, 0, windows.StringToUTF16Ptr(name))
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(ready)
		sid := user.User.Sid.String()
		if !same {
			sid = "S-1-0-0"
		}
		cmd := exec.Command(os.Args[0], "-test.run=^TestElevationHandoff$", "--", "elevated-start", name, sid, "-data=C:\\test path", "-ui=127.0.0.1:0")
		cmd.Env = append(os.Environ(), "WPR_HANDOFF_TEST=1")
		out, err := cmd.CombinedOutput()
		if (err == nil) != same {
			t.Fatalf("same=%v: %s %v", same, out, err)
		}
		result, err := windows.WaitForSingleObject(ready, 0)
		if err != nil || (result == windows.WAIT_OBJECT_0) != same {
			t.Fatalf("same=%v: %v %v", same, result, err)
		}
	}
}

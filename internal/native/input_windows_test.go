package native

import (
	"os"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// Run from a noninteractive Windows service session, never the user's desktop.
func TestRejectedInputReported(t *testing.T) {
	var id uint32
	if windows.ProcessIdToSessionId(uint32(os.Getpid()), &id) != nil || id != 0 {
		t.Skip("requires isolated Windows session 0")
	}
	before := InputFailures()
	MouseRel(0, 0)
	for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if InputFailures() != before {
			return
		}
	}
	t.Fatal("expected Windows to reject input on the noninteractive desktop")
}

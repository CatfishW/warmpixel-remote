//go:build !windows

package native

// MatchDisplayMode and RestoreDisplayModes are implemented on Windows hosts.
func MatchDisplayMode(displayID uint32, targetW, targetH int) bool { return false }
func RestoreDisplayModes()                                          {}

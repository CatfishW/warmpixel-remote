//go:build !android

package native

// MobileNav is a no-op on desktop hosts; Android implements system navigation actions.
func MobileNav(action string) {}

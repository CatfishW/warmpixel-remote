//go:build linux && !android

package native

// Linux key codes are evdev KEY_* values (X11 keycode = value + 8).
func hidToPlatform(hid uint16) (uint32, bool) {
	r, ok := keyIndex[hid]
	if !ok || r.lnx == none {
		return 0, false
	}
	return uint32(r.lnx), true
}

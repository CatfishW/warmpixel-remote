package native

func hidToPlatform(hid uint16) (uint32, bool) {
	r, ok := keyIndex[hid]
	if !ok || r.mac == none {
		return 0, false
	}
	return uint32(r.mac), true
}

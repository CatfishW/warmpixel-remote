//go:build !windows

package native

func (v *Video) ColorMode() string { return "sdr" }

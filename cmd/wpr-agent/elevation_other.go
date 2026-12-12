//go:build !windows

package main

import "errors"

func elevationMode() string               { return "" }
func prepareElevation()                   {}
func launchElevated(string, string) error { return errors.New("仅 Windows 支持管理员重启") }

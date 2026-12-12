//go:build !darwin && !windows

package main

import "github.com/CatfishW/warmpixel-remote/internal/host"

func platformStatus(st host.Settings, online bool) {}
func platformNotify(title, body string)            {}
func platformSessions(n int, online bool)          {}
func platformStop()                                {}

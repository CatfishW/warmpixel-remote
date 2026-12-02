//go:build darwin || linux

package main

import (
	"os"
	"os/signal"
	"syscall"

	"golang.org/x/term"
)

func watchResize(fd int, f func(w, h int)) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGWINCH)
	for range ch {
		if w, h, err := term.GetSize(fd); err == nil {
			f(w, h)
		}
	}
}

package main

import (
	"time"

	"golang.org/x/term"
)

func watchResize(fd int, f func(w, h int)) {
	lw, lh, _ := term.GetSize(fd)
	for range time.Tick(500 * time.Millisecond) {
		if w, h, err := term.GetSize(fd); err == nil && (w != lw || h != lh) {
			lw, lh = w, h
			f(w, h)
		}
	}
}

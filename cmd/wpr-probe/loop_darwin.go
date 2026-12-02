package main

import (
	"runtime"

	"github.com/CatfishW/warmpixel-remote/internal/native"
)

func init() { runtime.LockOSThread() }

func mainLoop() { native.RunMainLoop() }

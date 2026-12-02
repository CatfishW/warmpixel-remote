//go:build linux

package main

// Hidden Linux self-test for the input layer (not part of the documented CLI):
//
//	wpr-probe -input-test
//
// Moves the pointer with MouseAbs/MouseRel and checks CursorPos, clicks/scrolls, then
// types into whatever window is under the pointer with Key (HID usages) and Text.
// It runs from init() so it does not touch main.go's flag set.

import (
	"fmt"
	"os"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
)

func init() {
	for _, a := range os.Args[1:] {
		if a == "-input-test" || a == "--input-test" {
			os.Exit(inputTest())
		}
	}
}

func inputTest() int {
	if err := native.Init(); err != nil {
		fmt.Println("init:", err)
		return 1
	}
	ds := native.Displays()
	if len(ds) == 0 {
		fmt.Println("no displays")
		return 1
	}
	d := ds[0]
	for _, x := range ds {
		if x.Primary {
			d = x
		}
	}
	fmt.Printf("input-perm=%v display id=%d %dx%d+%d+%d\n", native.Perm(native.PermInput), d.ID, d.W, d.H, d.X, d.Y)
	fails := 0
	check := func(what string, wx, wy int) {
		var x, y int
		deadline := time.Now().Add(500 * time.Millisecond)
		for time.Now().Before(deadline) {
			x, y, _ = native.CursorPos()
			if abs(x-wx) <= 1 && abs(y-wy) <= 1 {
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
		ok := abs(x-wx) <= 1 && abs(y-wy) <= 1
		if !ok {
			fails++
		}
		fmt.Printf("%-24s want %4d,%-4d got %4d,%-4d %s\n", what, wx, wy, x, y, map[bool]string{true: "ok", false: "FAIL"}[ok])
	}
	t0 := time.Now()
	native.MouseAbs(d.ID, 0.25, 0.5)
	check("MouseAbs(0.25,0.5)", d.X+d.W/4, d.Y+d.H/2)
	fmt.Printf("  abs move visible after %.2f ms\n", float64(time.Since(t0).Microseconds())/1000)
	native.MouseAbs(d.ID, 0.75, 0.25)
	check("MouseAbs(0.75,0.25)", d.X+d.W*3/4, d.Y+d.H/4)
	native.MouseRel(-100, 50)
	check("MouseRel(-100,+50)", d.X+d.W*3/4-100, d.Y+d.H/4+50)
	// burst of 1000 small moves must coalesce, not lag
	t1 := time.Now()
	for i := 0; i < 1000; i++ {
		native.MouseAbs(d.ID, 0.5+float64(i%100)/1000, 0.5)
	}
	native.MouseAbs(d.ID, 0.5, 0.5)
	check("1000-move burst -> center", d.X+d.W/2, d.Y+d.H/2)
	fmt.Printf("  burst settled after %.2f ms\n", float64(time.Since(t1).Microseconds())/1000)

	native.MouseButton(2, true)
	native.MouseButton(2, false)
	native.MouseWheel(0, 250) // 2 notches down, 50 px kept
	native.MouseWheel(0, 50)  // + remainder = 1 more notch
	native.MouseWheel(-120, 0)

	// typing into the window under the pointer
	for _, h := range []uint16{0x0B, 0x0C} { // h i
		native.Key(h, true)
		native.Key(h, false)
	}
	native.Key(0xE1, true) // ShiftLeft + a
	native.Key(0x04, true)
	native.Key(0x04, false)
	native.Key(0xE1, false)
	native.Key(0x28, true) // Enter
	native.Key(0x28, false)
	native.Text("Hello, World! äöü €→世界 😀\n")
	native.Key(0xE0, true) // ControlLeft held, then ReleaseAll must lift it
	native.ReleaseAll()
	time.Sleep(400 * time.Millisecond)
	fmt.Println("typed: \"hiA\\n\" via Key and \"Hello, World! äöü €→世界 😀\\n\" via Text")
	if fails > 0 {
		fmt.Printf("%d pointer checks failed\n", fails)
		return 1
	}
	fmt.Println("pointer checks ok")
	return 0
}

func abs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

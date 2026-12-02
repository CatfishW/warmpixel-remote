//go:build darwin

// scktest: does creating a pion PeerConnection first break ScreenCaptureKit?
package main

import (
	"fmt"
	"os"
	"runtime"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
	"github.com/pion/webrtc/v4"
)

func init() { runtime.LockOSThread() }

func main() {
	native.Init()
	go func() {
		if d := os.Getenv("DELAY"); d != "" {
			dd, _ := time.ParseDuration(d)
			time.Sleep(dd)
			fmt.Println("waited", d)
		}
		if len(os.Args) > 1 && os.Args[1] == "pc" {
			pc, _ := webrtc.NewPeerConnection(webrtc.Configuration{})
			pc.CreateDataChannel("x", nil)
			o, _ := pc.CreateOffer(nil)
			pc.SetLocalDescription(o)
			time.Sleep(500 * time.Millisecond)
			fmt.Println("pc created")
		}
		if len(os.Args) > 1 && os.Args[1] == "displays-bg" {
			fmt.Println(len(native.Displays()), "displays (bg thread)")
		}
		n := 0
		v, err := native.StartVideo(native.VideoConfig{Width: 1600, Height: 1038, FPS: 60, BitrateKbps: 8000, Codec: native.CodecHEVC}, func(b []byte, k bool, c int64, e int32) { n++ })
		if err != nil {
			fmt.Println("start error:", err)
			os.Exit(1)
		}
		time.Sleep(1000 * time.Millisecond)
		fmt.Println("frames before audio:", n)
		if len(os.Args) > 2 && os.Args[2] == "audio" {
			a, err := native.StartAudio(func(p []float32) {})
			fmt.Println("audio start err:", err)
			time.Sleep(1500 * time.Millisecond)
			if a != nil {
				a.Stop()
			}
		} else {
			time.Sleep(1500 * time.Millisecond)
		}
		v.Stop()
		fmt.Println("frames total:", n)
		os.Exit(0)
	}()
	native.RunMainLoop()
}

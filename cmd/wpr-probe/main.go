// wpr-probe: exercises the native layer without networking.
//
//	wpr-probe                       list displays + permissions
//	wpr-probe -capture 5 -o out.h264 [-codec h264|hevc] [-fps 60] [-w 1920 -h 1080] [-kbps 20000]
//	wpr-probe -audio 3              capture 3 s of system audio, print peak level
//	wpr-probe -cursor 2             report cursor shape callbacks for 2 s
package main

import (
	"flag"
	"fmt"
	"math"
	"os"
	"runtime"
	"sort"
	"sync"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/native"
)

func main() {
	capSec := flag.Float64("capture", 0, "seconds of video to capture")
	out := flag.String("o", "", "write Annex-B elementary stream here")
	codec := flag.String("codec", "h264", "h264 | hevc | av1")
	fps := flag.Int("fps", 60, "frame rate")
	w := flag.Int("w", 0, "width (0 = native)")
	h := flag.Int("h", 0, "height (0 = native)")
	kbps := flag.Int("kbps", 20000, "bitrate")
	disp := flag.Uint("display", 0, "display id (0 = primary)")
	audioSec := flag.Float64("audio", 0, "seconds of audio to capture")
	cursorSec := flag.Float64("cursor", 0, "seconds of cursor watching")
	flag.Parse()

	if err := native.Init(); err != nil {
		fmt.Println("init:", err)
		os.Exit(1)
	}
	ds := native.Displays()
	fmt.Printf("os=%s/%s screen-perm=%v input-perm=%v h264=%v hevc=%v av1=%v\n", runtime.GOOS, runtime.GOARCH,
		native.Perm(native.PermScreen), native.Perm(native.PermInput),
		native.CodecSupported(native.CodecH264), native.CodecSupported(native.CodecHEVC), native.CodecSupported(native.CodecAV1))
	for _, d := range ds {
		fmt.Printf("display id=%d %q pos=%d,%d size=%dx%d pixels=%dx%d hz=%d primary=%v\n", d.ID, d.Name, d.X, d.Y, d.W, d.H, d.PW, d.PH, d.Refresh, d.Primary)
	}
	x, y, vis := native.CursorPos()
	fmt.Printf("cursor at %d,%d visible=%v\n", x, y, vis)

	go func() {
		if *capSec > 0 {
			runCapture(ds, uint32(*disp), *capSec, *out, *codec, *fps, *w, *h, *kbps)
		}
		if *audioSec > 0 {
			runAudio(*audioSec)
		}
		if *cursorSec > 0 {
			runCursor(*cursorSec)
		}
		os.Exit(0)
	}()
	mainLoop()
}

func runCapture(ds []native.Display, disp uint32, sec float64, out, codec string, fps, w, h, kbps int) {
	if disp == 0 {
		for _, d := range ds {
			if d.Primary {
				disp = d.ID
			}
		}
	}
	c := native.CodecH264
	switch codec {
	case "hevc", "h265":
		c = native.CodecHEVC
	case "av1":
		c = native.CodecAV1
	}
	var f *os.File
	if out != "" {
		var err error
		if f, err = os.Create(out); err != nil {
			fmt.Println(err)
			return
		}
		defer f.Close()
	}
	var mu sync.Mutex
	var frames, keys int
	var bytes int64
	var encs, lats []float64
	start := time.Now()
	v, err := native.StartVideo(native.VideoConfig{DisplayID: disp, Width: w, Height: h, FPS: fps, BitrateKbps: kbps, Codec: c}, func(data []byte, key bool, capUs int64, encUs int32) {
		now := native.NowUs()
		mu.Lock()
		defer mu.Unlock()
		frames++
		if key {
			keys++
		}
		bytes += int64(len(data))
		encs = append(encs, float64(encUs)/1000)
		lats = append(lats, float64(now-capUs)/1000)
		if f != nil {
			f.Write(data)
		}
	})
	if err != nil {
		fmt.Println("video start failed:", err)
		return
	}
	// Force a few keyframes mid-way to exercise the on-demand path.
	time.Sleep(time.Duration(sec*float64(time.Second)) / 2)
	v.Keyframe()
	time.Sleep(time.Duration(sec*float64(time.Second)) / 2)
	v.Stop()
	el := time.Since(start).Seconds()
	mu.Lock()
	defer mu.Unlock()
	fmt.Printf("video: %d frames (%d key) in %.2fs = %.1f fps, %.2f Mbit/s\n", frames, keys, el, float64(frames)/el, float64(bytes)*8/el/1e6)
	fmt.Printf("encode ms: %s\ncapture->encoded ms: %s\n", pct(encs), pct(lats))
}

func pct(v []float64) string {
	if len(v) == 0 {
		return "n/a"
	}
	s := append([]float64(nil), v...)
	sort.Float64s(s)
	at := func(p float64) float64 { return s[int(math.Min(float64(len(s)-1), p*float64(len(s))))] }
	return fmt.Sprintf("p50=%.2f p90=%.2f p99=%.2f max=%.2f", at(.5), at(.9), at(.99), s[len(s)-1])
}

func runAudio(sec float64) {
	var mu sync.Mutex
	var n int
	var peak float32
	a, err := native.StartAudio(func(pcm []float32) {
		mu.Lock()
		n += len(pcm) / 2
		for _, s := range pcm {
			if s > peak {
				peak = s
			} else if -s > peak {
				peak = -s
			}
		}
		mu.Unlock()
	})
	if err != nil {
		fmt.Println("audio start failed:", err)
		return
	}
	time.Sleep(time.Duration(sec * float64(time.Second)))
	a.Stop()
	fmt.Printf("audio: %d frames (%.0f/s), peak %.3f\n", n, float64(n)/sec, peak)
}

func runCursor(sec float64) {
	c := native.StartCursor(func(rgba []byte, w, h, hx, hy int) {
		fmt.Printf("cursor shape %dx%d hot=%d,%d bytes=%d\n", w, h, hx, hy, len(rgba))
	})
	time.Sleep(time.Duration(sec * float64(time.Second)))
	c.Stop()
}

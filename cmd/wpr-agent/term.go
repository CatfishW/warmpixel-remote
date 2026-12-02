package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"golang.org/x/term"

	"github.com/CatfishW/warmpixel-remote/internal/ctl"
	"github.com/CatfishW/warmpixel-remote/internal/host"
)

// runTerm implements `wpr-agent term`: an interactive remote shell in this terminal,
// over the same end-to-end encrypted P2P link (no screen capture on the host).
func runTerm(args []string) {
	fs := flag.NewFlagSet("term", flag.ExitOnError)
	server := fs.String("server", "", "rendezvous server (default: this device's configured server)")
	id := fs.String("id", "", "remote device code (9 digits)")
	pass := fs.String("password", os.Getenv("WPR_PASSWORD"), "verification code / security password (optional if this device is remembered in the app)")
	fs.Parse(args)
	if *id == "" && fs.NArg() > 0 {
		*id = fs.Arg(0)
	}
	if *id == "" {
		fmt.Fprintln(os.Stderr, "usage: wpr-agent term -id 123456789 [-password XXXXXX]")
		os.Exit(2)
	}
	if *server == "" {
		if cfg, err := host.LoadConfig(host.DataDir(), defaultServer); err == nil {
			*server = cfg.Get().Server
		} else {
			*server = defaultServer
		}
	}
	opts := ctl.Options{Server: *server, HostID: *id, Password: *pass, Mode: "terminal", Name: hostName() + " (终端)"}
	// No password given: use the pairing saved by the desktop app for this device.
	if opts.Password == "" {
		if pid, sec := savedPairing(host.DataDir(), *id); pid != "" {
			opts.PairID, opts.PairSecret = pid, sec
		}
	}
	fmt.Fprintf(os.Stderr, "连接 %s …\r\n", *id)
	c, err := ctl.Dial(context.Background(), opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "连接失败:", err)
		os.Exit(1)
	}
	defer c.Close()
	ctlDC, termDC := c.Channel(0), c.Channel(4)
	if ctlDC == nil || termDC == nil {
		fmt.Fprintln(os.Stderr, "连接失败: 数据通道不可用")
		os.Exit(1)
	}
	send := func(v any) {
		b, _ := json.Marshal(v)
		ctlDC.SendText(string(b))
	}
	done := make(chan string, 1)
	ready := make(chan struct{})
	var readyOnce sync.Once
	var once sync.Once
	finish := func(msg string) { once.Do(func() { done <- msg }) }

	termDC.OnMessage(func(m webrtc.DataChannelMessage) { os.Stdout.Write(m.Data) })
	ctlDC.OnMessage(func(m webrtc.DataChannelMessage) {
		var msg struct {
			T      string `json:"t"`
			Err    string `json:"err"`
			Reason string `json:"reason"`
			Caps   map[string]bool
		}
		if json.Unmarshal(m.Data, &msg) != nil {
			return
		}
		switch msg.T {
		case "hello":
			if !msg.Caps["terminal"] {
				finish("对方未开启远程终端")
			}
		case "term.ok":
			readyOnce.Do(func() { close(ready) })
		case "term.exit":
			finish("")
		case "term.err":
			finish("无法打开终端: " + msg.Err)
		case "bye":
			finish("会话已结束")
		}
	})
	// Wait for the control channel, then open a shell sized to this terminal.
	for i := 0; i < 100 && ctlDC.ReadyState() != webrtc.DataChannelStateOpen; i++ {
		time.Sleep(50 * time.Millisecond)
	}
	fd := int(os.Stdin.Fd())
	cols, rows, err := term.GetSize(fd)
	if err != nil {
		cols, rows = 100, 30
	}
	send(map[string]any{"t": "term.open", "cols": cols, "rows": rows})
	fmt.Fprintf(os.Stderr, "已连接 · %s · 退出远程 shell 即断开\r\n", c.Path())

	if term.IsTerminal(fd) {
		if old, err := term.MakeRaw(fd); err == nil {
			defer term.Restore(fd, old)
		}
	}
	go watchResize(fd, func(w, h int) { send(map[string]any{"t": "term.size", "cols": w, "rows": h}) })
	interactive := term.IsTerminal(fd)
	go func() {
		// Keystrokes before the remote PTY exists would be lost: wait for term.ok.
		select {
		case <-ready:
		case <-time.After(15 * time.Second):
			finish("远程终端没有响应")
			return
		}
		buf := make([]byte, 4096)
		for {
			n, err := os.Stdin.Read(buf)
			if n > 0 {
				termDC.Send(append([]byte(nil), buf[:n]...))
			}
			if err != nil {
				if interactive {
					finish("")
				}
				// Piped input (scripts): keep the session until the remote shell exits.
				return
			}
		}
	}()
	msg := <-done
	send(map[string]any{"t": "term.close"})
	send(map[string]any{"t": "bye"})
	time.Sleep(100 * time.Millisecond)
	if msg != "" {
		fmt.Fprintf(os.Stderr, "\r\n%s\r\n", msg)
	}
}

func hostName() string {
	h, _ := os.Hostname()
	return strings.TrimSuffix(h, ".local")
}

// savedPairing reads the pairing the desktop app stored for a device (devices.json).
func savedPairing(dataDir, id string) (string, string) {
	b, err := os.ReadFile(dataDir + string(os.PathSeparator) + "devices.json")
	if err != nil {
		return "", ""
	}
	var devs []struct {
		ID      string `json:"id"`
		Pairing *struct {
			ID     string `json:"id"`
			Secret string `json:"secret"`
		} `json:"pairing"`
	}
	if json.Unmarshal(b, &devs) != nil {
		return "", ""
	}
	want := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, id)
	for _, d := range devs {
		if d.ID == want && d.Pairing != nil {
			return d.Pairing.ID, d.Pairing.Secret
		}
	}
	return "", ""
}

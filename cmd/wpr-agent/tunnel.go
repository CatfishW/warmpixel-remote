package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"time"

	"github.com/CatfishW/warmpixel-remote/internal/ctl"
	"github.com/CatfishW/warmpixel-remote/internal/host"
)

type mapping struct{ local, target string }

type mappings []mapping

func (m *mappings) String() string { return fmt.Sprint(*m) }
func (m *mappings) Set(v string) error {
	parts := strings.SplitN(v, "=", 2)
	if len(parts) != 2 {
		return fmt.Errorf("want LOCAL=TARGET, e.g. 127.0.0.1:13389=192.168.1.10:3389")
	}
	*m = append(*m, mapping{parts[0], parts[1]})
	return nil
}

// runTunnel implements `wpr-agent tunnel`: port mapping over the encrypted P2P link.
func runTunnel(args []string) {
	fs := flag.NewFlagSet("tunnel", flag.ExitOnError)
	server := fs.String("server", "", "rendezvous server (default: this device's configured server)")
	id := fs.String("id", "", "remote device code (9 digits)")
	pass := fs.String("password", os.Getenv("WPR_PASSWORD"), "verification code / security password (or env WPR_PASSWORD)")
	asJSON := fs.Bool("json", false, "machine-readable status lines (for scripts / AI agents)")
	var maps mappings
	fs.Var(&maps, "L", "LOCAL=TARGET port mapping, repeatable (TARGET is dialled from the remote device)")
	fs.Parse(args)
	say := func(ev string, kv map[string]any) {
		if *asJSON {
			kv["event"] = ev
			b, _ := json.Marshal(kv)
			fmt.Println(string(b))
			return
		}
		fmt.Printf("%s %v\n", ev, kv)
	}
	if *id == "" || len(maps) == 0 {
		fmt.Fprintln(os.Stderr, "usage: wpr-agent tunnel -id 123456789 -password XXXXXX -L 127.0.0.1:13389=192.168.1.10:3389")
		os.Exit(2)
	}
	if *server == "" {
		if cfg, err := host.LoadConfig(host.DataDir(), defaultServer); err == nil {
			*server = cfg.Get().Server
		} else {
			*server = defaultServer
		}
	}
	t0 := time.Now()
	c, err := ctl.Dial(context.Background(), ctl.Options{Server: *server, HostID: *id, Password: *pass, Mode: "tunnel"})
	if err != nil {
		say("error", map[string]any{"error": err.Error()})
		os.Exit(1)
	}
	say("connected", map[string]any{"ms": time.Since(t0).Milliseconds(), "path": c.Path()})
	for _, m := range maps {
		ln, err := net.Listen("tcp", m.local)
		if err != nil {
			say("error", map[string]any{"error": err.Error(), "local": m.local})
			os.Exit(1)
		}
		say("listening", map[string]any{"local": ln.Addr().String(), "target": m.target})
		go func(ln net.Listener, target string) {
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				go func() {
					defer conn.Close()
					st, err := c.OpenTCP(target)
					if err != nil {
						say("error", map[string]any{"error": err.Error(), "target": target})
						return
					}
					defer st.Close()
					done := make(chan struct{}, 2)
					go func() { io.Copy(st, conn); done <- struct{}{} }()
					go func() { io.Copy(conn, st); done <- struct{}{} }()
					<-done
				}()
			}
		}(ln, m.target)
	}
	select {}
}

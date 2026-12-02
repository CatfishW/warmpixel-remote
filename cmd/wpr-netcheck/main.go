// wpr-netcheck: STUN binding RTT to relay nodes (UDP and TCP).
//
//	wpr-netcheck host:3478 [host2:3478 ...]
package main

import (
	"fmt"
	"net"
	"os"
	"time"

	"github.com/pion/stun/v3"
)

func probe(network, addr string) (time.Duration, string, error) {
	conn, err := net.DialTimeout(network, addr, 3*time.Second)
	if err != nil {
		return 0, "", err
	}
	defer conn.Close()
	c, err := stun.NewClient(conn)
	if err != nil {
		return 0, "", err
	}
	defer c.Close()
	best := time.Hour
	var mapped string
	for i := 0; i < 5; i++ {
		t0 := time.Now()
		done := make(chan error, 1)
		err := c.Start(stun.MustBuild(stun.TransactionID, stun.BindingRequest), func(ev stun.Event) {
			if ev.Error != nil {
				done <- ev.Error
				return
			}
			var x stun.XORMappedAddress
			if x.GetFrom(ev.Message) == nil {
				mapped = x.String()
			}
			done <- nil
		})
		if err != nil {
			return 0, "", err
		}
		select {
		case err := <-done:
			if err != nil {
				return 0, "", err
			}
			if d := time.Since(t0); d < best {
				best = d
			}
		case <-time.After(2 * time.Second):
			return 0, "", fmt.Errorf("timeout")
		}
	}
	return best, mapped, nil
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "-regions" {
		if err := regions(os.Args[2]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 2 && os.Args[1] == "-turn" {
		secret := os.Args[2]
		for _, a := range os.Args[3:] {
			if err := turnCheck(a, secret); err != nil {
				fmt.Printf("%-24s TURN FAIL: %v\n", a, err)
			}
		}
		return
	}
	for _, a := range os.Args[1:] {
		for _, nw := range []string{"udp4", "tcp4"} {
			d, m, err := probe(nw, a)
			if err != nil {
				fmt.Printf("%-28s %s  FAIL %v\n", a, nw, err)
				continue
			}
			fmt.Printf("%-28s %s  rtt=%-8s mapped=%s\n", a, nw, d.Round(100*time.Microsecond), m)
		}
	}
}
